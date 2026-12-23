/**
 * The conversion fallback (#15): turns a book the reader can't open (DOCX, RTF, DJVU...) or renders badly
 * (old MOBI, odd AZW3) into an EPUB with Calibre, and keeps that EPUB as the book's reading copy.
 *
 * - The original file is never changed. Its hash keeps doing duplicate detection, and it can still be
 *   downloaded (GET /api/books/:id/original).
 * - The EPUB goes into storage under converted/<id>.epub, next to the covers, and the book's row points at
 *   it. It is not in the rebuildable previews cache: a copy made again by another Calibre version would
 *   differ, and reading positions and highlights in it would no longer line up. Deleting the book deletes it.
 * - The work is a step of the per-book background job (#69), not a queue of its own: formats only the
 *   converter reads are converted when they are added (CONVERT_ON_IMPORT), others when someone asks.
 *   A click puts the book at the front of the job's queue. The job handles one book at a time and the
 *   converter itself runs one conversion at a time.
 * - A converted book is a different document: reading positions (CFIs) and highlights made in the original
 *   don't point at the same places in it. So the reader starts the converted copy afresh: the position in
 *   the original is kept in `original_locator`/`original_progress`, the live locator is cleared, and the
 *   web app leaves out highlights and bookmarks made before `converted_at` when it draws the EPUB (they
 *   stay listed with the book's notes). Older position writes from other devices lose to the reset.
 */
import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { BookRow, Db } from "../db.js";
import { extractEpub } from "../formats/epub.js";
import { CONTENT_TYPES, isConvertOnly } from "../formats/index.js";
import type { JobContext, JobStep, StepResult } from "../jobs.js";
import { HttpError } from "../library.js";
import type { Storage } from "../storage/index.js";
import { ConvertError, type Converter } from "./converter.js";
import { convertedKey } from "./readingCopy.js";

/** Formats the reader opens itself but may render badly; they are converted only when asked. */
const ON_REQUEST = ["mobi", "azw3"];
/** Formats only the converter makes readable (see ConvertOnlyFormat in db.ts). */
export const CONVERT_ONLY_FORMATS = ["docx", "odt", "rtf", "djvu", "lit", "pdb", "chm"];
export const canConvertFormat = (format: string) => isConvertOnly(format) || ON_REQUEST.includes(format);

export const CONVERT_STEP = "convert";

export interface ConversionDto {
  /** "none": no converted copy and none asked for; "done": the reader opens the converted copy. */
  state: "none" | "queued" | "converting" | "failed" | "done";
  error: string | null;
  convertedAt: string | null;
  /** The original's format. */
  from: string;
  /** A converter is set up and this format can go through it. */
  canConvert: boolean;
}

export interface ConversionsOptions {
  /** Convert formats only the converter reads as soon as they are added. */
  onImport: boolean;
  /** Larger originals are not even read (the converter would refuse them). */
  maxInputBytes: number;
  log?: (msg: string, err?: unknown) => void;
}

const services = new WeakMap<Db, Conversions>();

export class Conversions {
  constructor(
    private db: Db,
    private storage: Storage,
    private jobs: { enqueue(id: string, first?: boolean): void },
    public readonly converter: Converter | null,
    private opts: ConversionsOptions,
  ) {
    services.set(db, this);
  }

  get available(): boolean {
    return !!this.converter;
  }

  info() {
    return {
      available: this.available,
      kind: this.converter?.kind ?? null,
      onImport: this.available && this.opts.onImport,
      formats: this.available ? [...CONVERT_ONLY_FORMATS, ...ON_REQUEST] : [],
    };
  }

  getBook(id: string): BookRow {
    const b = this.db.prepare("SELECT * FROM books WHERE id = ?").get(id) as BookRow | undefined;
    if (!b) throw new HttpError(404, "Book not found");
    return b;
  }

  status(idOrBook: string | BookRow): ConversionDto {
    const b = typeof idOrBook === "string" ? this.getBook(idOrBook) : idOrBook;
    return {
      state: b.convert_state ?? (b.converted_key ? "done" : "none"),
      error: b.convert_error,
      convertedAt: b.converted_at,
      from: b.format,
      canConvert: this.available && canConvertFormat(b.format),
    };
  }

  /** Asks for a conversion (the one-click action). Runs before any other waiting book. */
  request(id: string): ConversionDto {
    const b = this.getBook(id);
    if (!this.converter) throw new HttpError(503, "No converter is set up (see docs/conversion.md).");
    if (!canConvertFormat(b.format)) throw new HttpError(415, `${b.format.toUpperCase()} books can't be converted.`);
    if (b.convert_state === "converting") return this.status(b);
    if (b.convert_state === "queued") {
      // Waiting (e.g. converted on import, behind other books): now someone is waiting for it.
      this.jobs.enqueue(id, true);
      return this.status(b);
    }
    this.db.transaction(() => {
      this.db.prepare("UPDATE books SET convert_state = 'queued', convert_error = NULL WHERE id = ?").run(id);
      // The step may have run for this book already (skipped, or failed): let it run again.
      this.db.prepare("DELETE FROM book_jobs WHERE book_id = ? AND step = ?").run(id, CONVERT_STEP);
    })();
    this.jobs.enqueue(id, true);
    return this.status(id);
  }

  /**
   * A book was just added: one only the converter can read is marked as waiting for its conversion
   * (CONVERT_ON_IMPORT), so the web app shows "converting" rather than a Convert button meanwhile.
   */
  noteAdded(id: string): void {
    if (!this.converter || !this.opts.onImport) return;
    this.db
      .prepare(`UPDATE books SET convert_state = 'queued' WHERE id = ? AND converted_key IS NULL AND convert_state IS NULL AND format IN (${CONVERT_ONLY_FORMATS.map(() => "?").join(", ")})`)
      .run(id, ...CONVERT_ONLY_FORMATS);
  }

  private setState(id: string, state: BookRow["convert_state"], error: string | null) {
    this.db.prepare("UPDATE books SET convert_state = ?, convert_error = ? WHERE id = ?").run(state, error, id);
  }

  private exists = (id: string) => !!this.db.prepare("SELECT 1 FROM books WHERE id = ?").get(id);

  /** The job step's work for one book. */
  async run(ctx: JobContext): Promise<StepResult> {
    const book = ctx.book;
    if (!this.converter) return { status: "unavailable" };
    const asked = book.convert_state === "queued" || book.convert_state === "converting";
    if (!asked && !(this.opts.onImport && isConvertOnly(book.format) && !book.converted_key)) return { status: "skipped", note: "not asked for" };
    this.setState(book.id, "converting", null);
    const stop = new AbortController();
    const poll = setInterval(() => ctx.stopping() && stop.abort(), 250);
    poll.unref();
    try {
      if (book.file_size > this.opts.maxInputBytes) {
        throw new ConvertError("too-large", `The file is bigger than the converter takes (${Math.round(this.opts.maxInputBytes / 1024 / 1024)} MB).`);
      }
      const epub = await this.converter.convert({ data: await ctx.read(), from: book.format, signal: stop.signal });
      if (!this.exists(book.id)) return { status: "skipped", note: "book was deleted" };
      const key = convertedKey(book.id);
      await this.storage.put(key, epub, CONTENT_TYPES.epub);
      if (!this.exists(book.id)) {
        await this.storage.delete(key).catch(() => {});
        return { status: "skipped", note: "book was deleted" };
      }
      await this.adopt(book, key, epub);
      return { status: "done", note: `${epub.length} bytes` };
    } catch (e) {
      const err = e instanceof ConvertError ? e : new ConvertError("failed", (e as Error).message);
      if (err.code === "aborted") {
        // Shutting down: asked for again at the next start.
        if (this.exists(book.id)) this.setState(book.id, "queued", null);
        return { status: "unavailable" };
      }
      if (this.exists(book.id)) this.setState(book.id, "failed", err.message);
      ctx.log(`converting ${book.file_name} to EPUB failed: ${err.message}`);
      return { status: "skipped", note: `failed: ${err.message}` };
    } finally {
      clearInterval(poll);
    }
  }

  /**
   * Makes the stored EPUB the book's reading copy. The position in the original is put aside and the
   * reader starts afresh (see the header); the contents list is taken from the EPUB, so its entries open
   * the right chapters.
   */
  private async adopt(book: BookRow, key: string, epub: Buffer): Promise<void> {
    const meta = await extractEpub(epub).catch(() => null);
    const hash = crypto.createHash("sha256").update(epub).digest("hex");
    const now = new Date().toISOString();
    const toc = meta?.toc?.length ? JSON.stringify(meta.toc) : null;
    const pages = meta?.pageCount && !book.page_count ? meta.pageCount : null;
    const sources = JSON.parse(book.meta_sources || "{}") as Record<string, string>;
    if (pages) sources.pageCount = meta?.pageCountEstimated ? "estimate" : "file";
    this.db
      .prepare(
        `UPDATE books SET converted_key = ?, converted_size = ?, converted_hash = ?, converted_at = ?,
           convert_state = NULL, convert_error = NULL,
           original_locator = CASE WHEN converted_key IS NULL THEN locator ELSE original_locator END,
           original_progress = CASE WHEN converted_key IS NULL THEN progress ELSE original_progress END,
           locator = NULL, progress_updated_at = ?, progress_device = NULL,
           toc = COALESCE(?, toc), page_count = COALESCE(?, page_count), meta_sources = ?,
           updated_at = ?
         WHERE id = ?`,
      )
      .run(key, epub.length, hash, now, now, toc, pages, JSON.stringify(sources), now, book.id);
  }
}

/** Step of the per-book job (#69): makes the converted copy, see Conversions.run. */
export const convertStep: JobStep = {
  name: CONVERT_STEP,
  version: 1,
  appliesTo: (b) =>
    b.convert_state === "queued" || b.convert_state === "converting" || (isConvertOnly(b.format) && !b.converted_key && b.convert_state === null),
  run: async (ctx) => services.get(ctx.db)?.run(ctx) ?? { status: "unavailable" },
};

export function registerConversionRoutes(app: FastifyInstance, conversions: Conversions, storage: Storage) {
  // Whether conversion is set up, so the web app shows the Convert action only then.
  app.get("/api/convert", async () => conversions.info());

  app.get<{ Params: { id: string } }>("/api/books/:id/conversion", async (req) => conversions.status(req.params.id));

  // The one-click conversion: answers at once, the web app polls the status above.
  app.post<{ Params: { id: string } }>("/api/books/:id/convert", async (req, reply) => reply.status(202).send(conversions.request(req.params.id)));

  // The original file, untouched, for a book whose reader opens the converted copy.
  app.get<{ Params: { id: string } }>("/api/books/:id/original", async (req, reply) => {
    const b = conversions.getBook(req.params.id);
    const obj = await storage.get(b.file_key);
    return reply
      .header("Content-Type", CONTENT_TYPES[b.format])
      .header("Content-Length", b.file_size)
      .header("Cache-Control", "private, no-cache")
      .header("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(b.file_name)}`)
      .send(obj.stream);
  });
}
