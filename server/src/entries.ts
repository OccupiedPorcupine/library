/**
 * Piece-by-piece access to zip-based books (#71): EPUB and CBZ are zip archives, so one chapter or one
 * comic page can be read out of the stored file with a couple of range reads instead of sending the whole
 * book. The central directory is read from the END of the file and kept in a small in-memory LRU.
 *
 * Anything unusual (zip64, encrypted entries, methods other than stored/deflate, a damaged directory) is
 * refused with a 4xx and a `code`, and the reader then falls back to downloading the whole file.
 */
import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { promisify } from "node:util";
import zlib from "node:zlib";
import type { Library } from "./library.js";
import { HttpError } from "./library.js";
import { isPreviewWidth, resizeImageToWebp } from "./previews.js";
import { readingCopy } from "./convert/readingCopy.js";
import type { Storage } from "./storage/index.js";

const inflateRaw = promisify(zlib.inflateRaw);

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
/** End-of-central-directory record (22 bytes) plus the longest possible comment. */
const TAIL = 22 + 65535;
const MAX_DIRECTORY_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 100_000;
/** Largest single entry we will inflate or send (declared size, and checked again on the real output). */
export const MAX_ENTRY_BYTES = 128 * 1024 * 1024;
const CACHE_BOOKS = 64;

export interface ZipEntry {
  name: string;
  /** Uncompressed size. */
  size: number;
  /** Stored (compressed) size. */
  csize: number;
  /** 0 = stored, 8 = deflate. */
  method: 0 | 8;
  /** Offset of the local header. */
  offset: number;
}
export interface ZipDirectory {
  entries: ZipEntry[];
  byName: Map<string, ZipEntry>;
  comment: string;
}

/** Why an archive can't be served piece by piece; the reader falls back to the whole file. */
export class ZipUnsupported extends HttpError {
  constructor(
    public code: "zip64" | "encrypted" | "malformed" | "unsupported" | "too-large",
    message: string,
  ) {
    super(422, message);
  }
}

/** Reads bytes `start` to `end` (inclusive) of a stored file. */
export type ReadRange = (start: number, end: number) => Promise<Buffer>;

/** Range reads of one stored file through the Storage interface (local, NAS, S3). */
export const storageRange =
  (storage: Storage, key: string): ReadRange =>
  async (start, end) => {
    const obj = await storage.get(key, { start, end });
    const chunks: Buffer[] = [];
    for await (const c of obj.stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
    return Buffer.concat(chunks);
  };

function decodeName(raw: Buffer, utf8: boolean): string {
  if (utf8) return raw.toString("utf8");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return raw.toString("latin1");
  }
}

/** Parses the central directory out of `cd` (exactly the directory bytes). Exported for tests. */
export function parseDirectory(cd: Buffer, count: number, comment: string, fileSize: number): ZipDirectory {
  const entries: ZipEntry[] = [];
  const byName = new Map<string, ZipEntry>();
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > cd.length || cd.readUInt32LE(p) !== CD_SIG) throw new ZipUnsupported("malformed", "Damaged central directory");
    const flags = cd.readUInt16LE(p + 8);
    const method = cd.readUInt16LE(p + 10);
    const csize = cd.readUInt32LE(p + 20);
    const size = cd.readUInt32LE(p + 24);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    const offset = cd.readUInt32LE(p + 42);
    if (p + 46 + nameLen > cd.length) throw new ZipUnsupported("malformed", "Damaged central directory");
    const name = decodeName(cd.subarray(p + 46, p + 46 + nameLen), (flags & 0x800) !== 0);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue; // folders carry nothing to read
    if (flags & 1 || method === 99) throw new ZipUnsupported("encrypted", "Encrypted archive");
    if (csize === 0xffffffff || size === 0xffffffff || offset === 0xffffffff) throw new ZipUnsupported("zip64", "zip64 archive");
    if (method !== 0 && method !== 8) throw new ZipUnsupported("unsupported", `Unsupported compression method ${method}`);
    if (offset + 30 + nameLen + csize > fileSize) throw new ZipUnsupported("malformed", "Entry runs past the end of the file");
    if (method === 0 && csize !== size) throw new ZipUnsupported("malformed", "Stored entry with two sizes");
    const entry: ZipEntry = { name, size, csize, method, offset };
    entries.push(entry);
    byName.set(name, entry);
  }
  return { entries, byName, comment };
}

/** Reads the zip directory from the end of a file with one or two range reads. */
export async function readDirectory(readRange: ReadRange, fileSize: number): Promise<ZipDirectory> {
  if (fileSize < 22) throw new ZipUnsupported("malformed", "Not a zip file");
  const tailStart = Math.max(0, fileSize - TAIL);
  const tail = await readRange(tailStart, fileSize - 1);
  let e = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIG && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
      e = i;
      break;
    }
  }
  if (e < 0) throw new ZipUnsupported("malformed", "No zip directory found");
  if (e >= 20 && tail.readUInt32LE(e - 20) === ZIP64_LOCATOR_SIG) throw new ZipUnsupported("zip64", "zip64 archive");
  if (tail.readUInt16LE(e + 4) !== 0 || tail.readUInt16LE(e + 6) !== 0) throw new ZipUnsupported("unsupported", "Split archive");
  const count = tail.readUInt16LE(e + 10);
  const cdSize = tail.readUInt32LE(e + 12);
  const cdOffset = tail.readUInt32LE(e + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ZipUnsupported("zip64", "zip64 archive");
  if (count > MAX_ENTRIES || cdSize > MAX_DIRECTORY_BYTES) throw new ZipUnsupported("too-large", "Directory too large");
  if (cdOffset + cdSize > fileSize) throw new ZipUnsupported("malformed", "Directory runs past the end of the file");
  const comment = tail.subarray(e + 22).toString("utf8");
  const cd =
    cdOffset >= tailStart
      ? tail.subarray(cdOffset - tailStart, cdOffset - tailStart + cdSize)
      : cdSize
        ? await readRange(cdOffset, cdOffset + cdSize - 1)
        : Buffer.alloc(0);
  return parseDirectory(cd, count, comment, fileSize);
}

/** The bytes of one entry, inflated when it is deflated. */
export async function readEntry(readRange: ReadRange, fileSize: number, entry: ZipEntry): Promise<Buffer> {
  if (entry.size > MAX_ENTRY_BYTES || entry.csize > MAX_ENTRY_BYTES) throw new ZipUnsupported("too-large", "Entry too large");
  // One read for header plus data. The local extra field can differ from the directory's, so ask for a little more
  // than the likely end and fetch the rest only if the header turns out longer.
  const guess = 30 + Buffer.byteLength(entry.name) + 64 + entry.csize;
  const end = Math.min(fileSize - 1, entry.offset + guess - 1);
  let buf = await readRange(entry.offset, end);
  if (buf.length < 30 || buf.readUInt32LE(0) !== LOCAL_SIG) throw new ZipUnsupported("malformed", "Damaged entry header");
  const dataStart = 30 + buf.readUInt16LE(26) + buf.readUInt16LE(28);
  const dataEnd = dataStart + entry.csize;
  if (entry.offset + dataEnd > fileSize) throw new ZipUnsupported("malformed", "Entry runs past the end of the file");
  if (buf.length < dataEnd) {
    buf = Buffer.concat([buf, await readRange(entry.offset + buf.length, entry.offset + dataEnd - 1)]);
  }
  const raw = buf.subarray(dataStart, dataEnd);
  if (entry.method === 0) return raw;
  let out: Buffer;
  try {
    // The directory's size is only a claim: cap the real output at it so a lying entry can't balloon in memory.
    out = await inflateRaw(raw, { maxOutputLength: Math.max(1, entry.size) });
  } catch {
    throw new ZipUnsupported("malformed", "Entry does not inflate to its declared size");
  }
  if (out.length !== entry.size) throw new ZipUnsupported("malformed", "Entry does not inflate to its declared size");
  return out;
}

const TYPES: Record<string, string> = {
  xhtml: "application/xhtml+xml", html: "text/html", htm: "text/html", xml: "application/xml", opf: "application/oebps-package+xml",
  ncx: "application/x-dtbncx+xml", css: "text/css", js: "text/javascript", json: "application/json", txt: "text/plain",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  bmp: "image/bmp", svg: "image/svg+xml", jxl: "image/jxl", ttf: "font/ttf", otf: "font/otf", woff: "font/woff",
  woff2: "font/woff2", mp3: "audio/mpeg", mp4: "video/mp4", smil: "application/smil+xml", pls: "application/pls+xml",
};
export const entryType = (name: string) => TYPES[name.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";

/** Entry names come from the URL: refuse anything that is not a plain relative path inside the archive. */
export function safeEntryName(name: string): boolean {
  if (!name || name.length > 1024 || name.includes("\0") || name.includes("\\") || name.startsWith("/")) return false;
  return !name.split("/").some((seg) => seg === ".." || seg === ".");
}

class DirectoryCache {
  private map = new Map<string, ZipDirectory>();
  private pending = new Map<string, Promise<ZipDirectory>>();
  get(key: string, load: () => Promise<ZipDirectory>): Promise<ZipDirectory> {
    const hit = this.map.get(key);
    if (hit) {
      this.map.delete(key);
      this.map.set(key, hit);
      return Promise.resolve(hit);
    }
    let p = this.pending.get(key);
    if (!p) {
      p = load()
        .then((dir) => {
          this.map.set(key, dir);
          if (this.map.size > CACHE_BOOKS) this.map.delete(this.map.keys().next().value as string);
          return dir;
        })
        .finally(() => this.pending.delete(key));
      this.pending.set(key, p);
    }
    return p;
  }
}

export function registerEntryRoutes(app: FastifyInstance, library: Library, storage: Storage) {
  const cache = new DirectoryCache();
  const immutable = "private, max-age=31536000, immutable";

  const open = (id: string) => {
    // A converted book is read from its EPUB (#15).
    const book = readingCopy(library.getBook(id));
    if (book.format !== "epub" && book.format !== "cbz") throw new ZipUnsupported("unsupported", "Not a zip-based book");
    return { book, dir: cache.get(`${book.id}:${book.file_hash}`, () => readDirectory(storageRange(storage, book.file_key), book.file_size)) };
  };
  const matches = (header: string | undefined, etag: string) => !!header && header.split(",").some((t) => t.trim().replace(/^W\//, "") === etag);

  app.get<{ Params: { id: string } }>("/api/books/:id/entries", async (req, reply) => {
    const { book, dir } = open(req.params.id);
    const d = await dir;
    const etag = `"${book.file_hash}-entries"`;
    reply.header("ETag", etag).header("Cache-Control", immutable);
    if (matches(req.headers["if-none-match"], etag)) return reply.status(304).send();
    return { entries: d.entries.map(({ name, size, csize, method }) => ({ name, size, csize, method })), comment: d.comment };
  });

  // At most two images are resized at once, so a strip of 300 thumbnails can't swamp the server (#72).
  let resizing = 0;
  const resizeWaiters: (() => void)[] = [];
  const resizeSlot = async () => {
    while (resizing >= 2) await new Promise<void>((r) => resizeWaiters.push(r));
    resizing++;
    return () => {
      resizing--;
      resizeWaiters.shift()?.();
    };
  };

  app.get<{ Params: { id: string; "*": string }; Querystring: { w?: string } }>("/api/books/:id/entry/*", async (req, reply) => {
    const name = req.params["*"];
    if (!safeEntryName(name)) throw new HttpError(400, "Bad entry path");
    // ?w=160 (or 1200): a small WebP of an image entry instead of the full picture (comic page thumbnails, #72).
    const w = req.query.w === undefined ? null : Number(req.query.w);
    if (w !== null && (!isPreviewWidth(w) || !/^image\/(jpeg|png|gif|webp|bmp|avif)$/.test(entryType(name)))) {
      throw new HttpError(400, "w must be 160 or 1200 and the entry an image");
    }
    const { book, dir } = open(req.params.id);
    const entry = (await dir).byName.get(name);
    if (!entry) throw new HttpError(404, "No such entry");
    const etag = `"${book.file_hash}-${crypto.createHash("sha1").update(name).digest("hex").slice(0, 16)}${w ? `-w${w}` : ""}"`;
    reply.header("ETag", etag).header("Cache-Control", immutable);
    if (matches(req.headers["if-none-match"], etag)) return reply.status(304).send();
    const data = await readEntry(storageRange(storage, book.file_key), book.file_size, entry);
    if (w) {
      const done = await resizeSlot();
      try {
        const small = await resizeImageToWebp(data, w as 160 | 1200).catch(() => {
          throw new HttpError(415, "Can't resize this image");
        });
        return reply.header("Content-Type", "image/webp").send(small);
      } finally {
        done();
      }
    }
    return reply
      .header("Content-Type", entryType(name))
      // Book content is untrusted: if one of these URLs is opened directly, scripts in it get no access to the app.
      .header("Content-Security-Policy", "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'")
      .header("X-Content-Type-Options", "nosniff")
      .send(data);
  });
}

