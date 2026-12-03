/**
 * Server-rendered page previews for PDFs (#72): a 160 px thumbnail and a 1200 px picture of each page,
 * as WebP, so the reader can show something at once while pdf.js loads, and the thumbnail strip never
 * asks pdf.js to draw tiny pages.
 *
 * Rendering is done by `pdftoppm` (poppler-utils): one page per process (-f/-l), low CPU priority, a few
 * MB of memory, the PDF is never loaded into Node. Its raw PPM output is turned into WebP with
 * @napi-rs/canvas, which the app already depends on. The 160 px picture is scaled down from the 1200 px one.
 *
 * Storage is a rebuildable cache on local disk (not next to the book files, and never in S3):
 *   <cache>/<bookId>/<hash12>-<file_version>/<page>-<width>.webp
 * The file version is part of the path, so a repacked book (#69) starts clean and its old previews are
 * deleted. The cache has a size cap; when it is full the books opened least recently are removed whole.
 */
import { execFile, spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createCanvas, ImageData, type Canvas } from "@napi-rs/canvas";
import type { BookRow, Db } from "./db.js";
import type { JobContext, JobStep } from "./jobs.js";

const exec = promisify(execFile);

export const PREVIEW_WIDTHS = [160, 1200] as const;
export type PreviewWidth = (typeof PREVIEW_WIDTHS)[number];
export const isPreviewWidth = (w: number): w is PreviewWidth => (PREVIEW_WIDTHS as readonly number[]).includes(w);

const QUALITY: Record<PreviewWidth, number> = { 160: 70, 1200: 75 };
/** pdftoppm output above this (a freakishly tall page) is refused. */
const MAX_PPM_BYTES = 64 * 1024 * 1024;
const RENDER_TIMEOUT_MS = 30_000;
/** A source copy of a PDF stays on disk this long after its last use. */
const SOURCE_IDLE_MS = 30_000;
/** Roughly what one page costs on disk, to decide whether there is room for more. */
const PAGE_BYTES_ESTIMATE = 100 * 1024;

let toolFound: Promise<boolean> | null = null;
/** Whether `pdftoppm` is on PATH (checked once). */
export function hasPdftoppm(): Promise<boolean> {
  toolFound ??= exec("pdftoppm", ["-v"]).then(
    () => true,
    () => false,
  );
  return toolFound;
}

/** Runs a poppler tool at the lowest CPU priority; resolves with stdout. */
function run(cmd: string, args: string[], limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    try {
      if (child.pid) os.setPriority(child.pid, 19);
    } catch {
      // not allowed on this platform: normal priority
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), RENDER_TIMEOUT_MS);
    child.stdout.on("data", (d: Buffer) => {
      size += d.length;
      if (size > limit) child.kill("SIGKILL");
      else chunks.push(d);
    });
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => (clearTimeout(timer), reject(e)));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && size <= limit) resolve(Buffer.concat(chunks));
      else reject(new Error(`${cmd} failed (${code}): ${size > limit ? "output too large" : err.trim().split("\n")[0]}`));
    });
  });
}

interface Raster {
  width: number;
  height: number;
  /** RGBA */
  data: Uint8ClampedArray;
}

/** Parses a binary PPM (P6, 8 bit) into RGBA pixels. */
export function parsePpm(buf: Buffer): Raster {
  let p = 0;
  const token = () => {
    while (p < buf.length && /\s/.test(String.fromCharCode(buf[p]!))) p++;
    if (buf[p] === 0x23) {
      while (p < buf.length && buf[p] !== 0x0a) p++;
      return token();
    }
    const s = p;
    while (p < buf.length && !/\s/.test(String.fromCharCode(buf[p]!))) p++;
    return buf.toString("latin1", s, p);
  };
  if (token() !== "P6") throw new Error("not a PPM");
  const width = Number(token());
  const height = Number(token());
  if (Number(token()) !== 255) throw new Error("unsupported PPM depth");
  p++; // the single whitespace after the header
  if (!width || !height || buf.length - p < width * height * 3) throw new Error("short PPM");
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0, j = p; i < data.length; i += 4, j += 3) {
    data[i] = buf[j]!;
    data[i + 1] = buf[j + 1]!;
    data[i + 2] = buf[j + 2]!;
    data[i + 3] = 255;
  }
  return { width, height, data };
}

function canvasOf(r: Raster) {
  const c = createCanvas(r.width, r.height);
  c.getContext("2d").putImageData(new ImageData(r.data, r.width, r.height), 0, 0);
  return c;
}

const webp = (c: Canvas, w: PreviewWidth) => c.encode("webp", QUALITY[w]);

/** Scales a canvas to `width` pixels wide and encodes it as WebP. */
async function scaledWebp(src: Canvas, width: PreviewWidth): Promise<Buffer> {
  if (src.width <= width) return webp(src, width);
  const h = Math.max(1, Math.round((src.height * width) / src.width));
  const out = createCanvas(width, h);
  const ctx = out.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, 0, 0, width, h);
  return webp(out, width);
}

/** Resizes an image (any format the canvas decodes) to WebP at `width`. Used for comic page thumbnails. */
export async function resizeImageToWebp(data: Buffer, width: PreviewWidth): Promise<Buffer> {
  const { loadImage } = await import("@napi-rs/canvas");
  const img = await loadImage(data);
  if (img.width * img.height > 120_000_000) throw new Error("image too large");
  const c = createCanvas(img.width, img.height);
  c.getContext("2d").drawImage(img, 0, 0);
  return scaledWebp(c, width);
}

export class PreviewService {
  private total: number | null = null;
  private inflight = new Map<string, Promise<void>>();
  private onDemand = 0;
  private slots = 2;
  private waiters: (() => void)[] = [];
  private sources = new Map<string, { file: Promise<string>; dir: string; refs: number; timer?: NodeJS.Timeout }>();
  private touched = new Map<string, number>();
  private writesSinceEvict = 0;
  private prefetchQueue: { book: BookRow; page: number; width: PreviewWidth }[] = [];
  private prefetching = false;
  private active = new Set<string>();
  private closed = false;

  constructor(
    public root: string,
    public maxBytes: number,
    private readSource: (book: BookRow, to: string) => Promise<void>,
    private log: (msg: string, err?: unknown) => void = () => {},
  ) {}

  private bookDir = (bookId: string) => path.join(this.root, bookId);
  private versionDir = (b: Pick<BookRow, "id" | "file_hash" | "file_version">) =>
    path.join(this.bookDir(b.id), `${b.file_hash.slice(0, 12)}-${b.file_version}`);
  filePath = (b: Pick<BookRow, "id" | "file_hash" | "file_version">, page: number, w: PreviewWidth) =>
    path.join(this.versionDir(b), `${page}-${w}.webp`);

  async exists(book: BookRow, page: number, w: PreviewWidth): Promise<boolean> {
    return fsp.stat(this.filePath(book, page, w)).then(
      (s) => s.isFile(),
      () => false,
    );
  }

  /** Bytes in the cache. Scanned once, then kept up to date. */
  async size(): Promise<number> {
    if (this.total === null) this.total = (await this.scan()).reduce((n, b) => n + b.bytes, 0);
    return this.total;
  }

  private async scan(): Promise<{ id: string; bytes: number; used: number }[]> {
    const out: { id: string; bytes: number; used: number }[] = [];
    let ids: string[] = [];
    try {
      ids = await fsp.readdir(this.root);
    } catch {
      return out;
    }
    for (const id of ids) {
      if (id.startsWith(".")) continue;
      const dir = this.bookDir(id);
      let bytes = 0;
      let used = 0;
      try {
        used = (await fsp.stat(dir)).mtimeMs;
        for (const v of await fsp.readdir(dir)) {
          if (v === ".used") {
            used = (await fsp.stat(path.join(dir, v))).mtimeMs;
            continue;
          }
          const vdir = path.join(dir, v);
          const st = await fsp.stat(vdir);
          if (!st.isDirectory()) continue;
          for (const f of await fsp.readdir(vdir)) bytes += (await fsp.stat(path.join(vdir, f)).catch(() => null))?.size ?? 0;
        }
      } catch {
        continue;
      }
      out.push({ id, bytes, used });
    }
    return out;
  }

  /** Marks a book as opened just now (at most once a minute), so eviction removes the others first. */
  async touch(bookId: string): Promise<void> {
    const now = Date.now();
    if (now - (this.touched.get(bookId) ?? 0) < 60_000) return;
    this.touched.set(bookId, now);
    const f = path.join(this.bookDir(bookId), ".used");
    await fsp.mkdir(this.bookDir(bookId), { recursive: true });
    const t = new Date(now);
    await fsp.utimes(f, t, t).catch(async () => fsp.writeFile(f, ""));
  }

  /** Removes the least recently opened books until the cache is under 90 % of its cap. */
  async evict(keep: string[] = []): Promise<number> {
    const books = await this.scan();
    let total = books.reduce((n, b) => n + b.bytes, 0);
    const protectedIds = new Set([...keep, ...this.active]);
    let removed = 0;
    if (total > this.maxBytes) {
      for (const b of books.sort((a, c) => a.used - c.used)) {
        if (total <= this.maxBytes * 0.9) break;
        if (protectedIds.has(b.id)) continue;
        await fsp.rm(this.bookDir(b.id), { recursive: true, force: true });
        this.touched.delete(b.id);
        total -= b.bytes;
        removed++;
      }
    }
    this.total = total;
    this.writesSinceEvict = 0;
    return removed;
  }

  /** Deletes all previews of a book (the book was deleted). */
  async deleteBook(bookId: string): Promise<void> {
    this.prefetchQueue = this.prefetchQueue.filter((q) => q.book.id !== bookId);
    await fsp.rm(this.bookDir(bookId), { recursive: true, force: true });
    this.touched.delete(bookId);
    this.total = null;
  }

  /** Removes previews of older versions of this book's file. */
  private async dropStale(book: BookRow): Promise<void> {
    const keep = path.basename(this.versionDir(book));
    try {
      for (const v of await fsp.readdir(this.bookDir(book.id))) {
        if (v !== keep && v !== ".used") {
          await fsp.rm(path.join(this.bookDir(book.id), v), { recursive: true, force: true });
          this.total = null;
        }
      }
    } catch {
      // nothing there yet
    }
  }

  // --- limiting -------------------------------------------------------------------------------

  private async acquire(): Promise<void> {
    if (this.slots > 0) return void this.slots--;
    await new Promise<void>((r) => this.waiters.push(r));
  }
  private release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.slots++;
  }

  // --- source copy ----------------------------------------------------------------------------

  /** A local copy of the book's PDF, shared by everyone rendering it and deleted shortly after last use. */
  async withSource<T>(book: BookRow, fn: (file: string) => Promise<T>): Promise<T> {
    const key = `${book.id}:${book.file_version}`;
    for (const [k, s] of this.sources) {
      if (k !== key && s.refs === 0) this.dropSource(k);
    }
    let s = this.sources.get(key);
    if (!s) {
      const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "library-preview-"));
      const file = path.join(dir, "book.pdf");
      s = { dir, refs: 0, file: this.readSource(book, file).then(() => file) };
      s.file.catch(() => this.dropSource(key));
      this.sources.set(key, s);
    }
    if (s.timer) clearTimeout(s.timer);
    s.refs++;
    try {
      return await fn(await s.file);
    } finally {
      s.refs--;
      if (s.refs === 0 && this.sources.get(key) === s) {
        s.timer = setTimeout(() => this.dropSource(key), SOURCE_IDLE_MS);
        s.timer.unref();
      }
    }
  }
  private dropSource(key: string): void {
    const s = this.sources.get(key);
    if (!s) return;
    if (s.timer) clearTimeout(s.timer);
    this.sources.delete(key);
    void fsp.rm(s.dir, { recursive: true, force: true });
  }

  async pageCount(book: BookRow, file: string): Promise<number | null> {
    if (book.page_count) return book.page_count;
    try {
      const out = (await run("pdfinfo", [file], 1024 * 1024)).toString();
      const m = /^Pages:\s+(\d+)/m.exec(out);
      return m ? Number(m[1]) : null;
    } catch {
      return null;
    }
  }

  // --- rendering ------------------------------------------------------------------------------

  private async write(book: BookRow, page: number, w: PreviewWidth, data: Buffer): Promise<void> {
    const file = this.filePath(book, page, w);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, file);
    if (this.total !== null) this.total += data.length;
  }

  /** Renders one page with pdftoppm. Resolves false if the page does not exist or can't be drawn. */
  private async raster(file: string, page: number, width: number): Promise<Raster | null> {
    try {
      const ppm = await run("pdftoppm", ["-f", String(page), "-l", String(page), "-scale-to-x", String(width), "-scale-to-y", "-1", file], MAX_PPM_BYTES);
      return ppm.length ? parsePpm(ppm) : null;
    } catch (e) {
      this.log(`preview of page ${page}`, e);
      return null;
    }
  }

  /**
   * Renders and stores a page. A 1200 px render also stores the 160 px one (scaled down from it); a 160 px
   * request renders at 160 directly, which is cheaper. Concurrent calls for the same page share one render.
   */
  async render(book: BookRow, page: number, w: PreviewWidth, file: string): Promise<boolean> {
    const key = `${book.id}:${book.file_version}:${page}:${w}`;
    let p = this.inflight.get(key);
    if (!p) {
      p = (async () => {
        await this.acquire();
        this.active.add(book.id);
        try {
          const r = await this.raster(file, page, w);
          if (!r) return;
          await this.dropStale(book);
          const c = canvasOf(r);
          await this.write(book, page, w, await scaledWebp(c, w));
          if (w === 1200 && !(await this.exists(book, page, 160))) await this.write(book, page, 160, await scaledWebp(c, 160));
        } finally {
          this.active.delete(book.id);
          this.release();
        }
      })().finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    await p;
    return this.exists(book, page, w);
  }

  /**
   * The path of a preview, rendering it first if needed. Resolves null when the page can't be rendered.
   * `file` is a local copy of the PDF (see withSource). Waits as long as the render takes: the route puts
   * its own timeout around it.
   */
  async ensure(book: BookRow, page: number, w: PreviewWidth): Promise<string | null> {
    const have = this.filePath(book, page, w);
    if (await this.exists(book, page, w)) {
      void this.touch(book.id).catch(() => {});
      return have;
    }
    this.onDemand++;
    try {
      const ok = await this.withSource(book, (file) => this.render(book, page, w, file));
      if (!ok) return null;
    } finally {
      this.onDemand--;
    }
    void this.touch(book.id).catch(() => {});
    if (++this.writesSinceEvict >= 20) void this.evict([book.id]).catch((e) => this.log("preview cache eviction", e));
    return have;
  }

  /** True while someone is waiting for a page; background work should step aside. */
  get busy(): boolean {
    return this.onDemand > 0;
  }

  /** Queues the pages around the one just requested, rendered one at a time when nobody is waiting. */
  prefetch(book: BookRow, pages: number[], w: PreviewWidth): void {
    if (this.closed) return;
    for (const page of pages) {
      if (this.prefetchQueue.length >= 8) break;
      if (!this.prefetchQueue.some((q) => q.book.id === book.id && q.page === page && q.width === w))
        this.prefetchQueue.push({ book, page, width: w });
    }
    if (!this.prefetching) {
      this.prefetching = true;
      void this.drainPrefetch().finally(() => (this.prefetching = false));
    }
  }

  private async drainPrefetch(): Promise<void> {
    while (this.prefetchQueue.length && !this.closed) {
      while (this.busy && !this.closed) await sleep(50);
      const job = this.prefetchQueue.shift()!;
      try {
        if (!(await this.exists(job.book, job.page, job.width))) {
          await this.withSource(job.book, async (file) => {
            const n = await this.pageCount(job.book, file);
            if (n && job.page <= n) await this.render(job.book, job.page, job.width, file);
          });
        }
      } catch (e) {
        this.log("preview prefetch", e);
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.prefetchQueue = [];
    await Promise.allSettled([...this.inflight.values()]);
    for (const k of [...this.sources.keys()]) this.dropSource(k);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The job step finds the running service through the database it was given, so several apps in one
// process (tests) never share one.
const services = new WeakMap<Db, PreviewService>();
export const registerPreviewService = (db: Db, s: PreviewService) => void services.set(db, s);

let warned = false;

/**
 * Step 4 of the per-book job (#72): render page previews. The page being read (and its neighbours) and
 * the first pages go first, then the rest in order, one page at a time with the cache's other users
 * served first. It never evicts other books: when the cache has no room it stops, and the missing pages
 * are rendered when someone asks for them. Pages already on disk are skipped, so a restart carries on.
 */
export const previewStep: JobStep = {
  name: "previews",
  version: 1,
  appliesTo: (b) => b.format === "pdf",
  async run(ctx: JobContext) {
    const svc = services.get(ctx.db);
    if (!svc) return { status: "unavailable" };
    if (!(await hasPdftoppm())) {
      if (!warned) (warned = true), ctx.log("pdftoppm is not installed: skipping page previews");
      return { status: "unavailable" };
    }
    return svc.withSource(ctx.book, async (file) => {
      const n = await svc.pageCount(ctx.book, file);
      if (!n) return { status: "skipped", note: "unknown page count" } as const;
      const saved = /^page:(\d+)$/.exec(ctx.book.locator ?? "")?.[1];
      const first = [1, ...(saved ? [-1, 0, 1, 2].map((d) => Number(saved) + d) : [])];
      const order = [...new Set([...first.filter((p) => p >= 1 && p <= n), ...Array.from({ length: n }, (_, i) => i + 1)])];
      let failures = 0;
      for (const page of order) {
        if (ctx.stopping()) return { status: "unavailable" } as const;
        if (!services.get(ctx.db)) return { status: "unavailable" } as const;
        if (await svc.exists(ctx.book, page, 1200)) continue;
        if ((await svc.size()) + PAGE_BYTES_ESTIMATE > svc.maxBytes * 0.9) return { status: "skipped", note: "preview cache is full; the rest render on demand" } as const;
        while (svc.busy && !ctx.stopping()) await sleep(50);
        if (!(await svc.render(ctx.book, page, 1200, file))) {
          if (++failures >= 5) return { status: "skipped", note: "pages could not be rendered" } as const;
        } else failures = 0;
        await sleep(5);
      }
      return { status: "done", note: `${n} pages` } as const;
    });
  },
};

export function previewCacheDir(dataDir: string): string {
  return path.join(dataDir, "previews");
}
