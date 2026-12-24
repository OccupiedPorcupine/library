import { effectiveLabels, type LabelSummary } from "./pageLabels.js";
import crypto from "node:crypto";
import path from "node:path";
import type { Readable } from "node:stream";
import { ownsFile, type BookRow, type Db, type ShelfRow, type ShelfSuggestionRow } from "./db.js";
import { importProblem } from "./formats/drm.js";
import { CONTENT_TYPES, detectFormat, extractMeta, isConvertOnly, isSupported, titleFromFileName, type TocEntry } from "./formats/index.js";
import { CONVERTED_PREFIX, readingCopy } from "./convert/readingCopy.js";
import { imageSize, sniffImage } from "./formats/images.js";
import { repackEpubZip } from "./formats/repack.js";
import { type AiOptions, aiChat, aiEnabled, aiMetadata, aiSortShelves, CHAT_ACTIONS, type ChatAction } from "./metadata/ai.js";
import { type BookMeta, fromFile, isJunkMeta, META_FIELDS, mergeAi, mergeOnline, type MetaField, type Sources, wantsOnlineCover } from "./metadata/enrich.js";
import { spineColorFromCover } from "./metadata/color.js";
import { parseIsbn } from "./metadata/isbn.js";
import { googleBooks, LookupError, type LookupQuery, openLibrary, type OnlineMeta, type OnlineOptions } from "./metadata/online.js";
import type { Storage } from "./storage/index.js";
import { tagsByBook, tagsOfBook } from "./tags.js";

/** Cloth-binding colours for CSS-drawn spines (see docs/performance.md: spines need no images). */
const SPINE_COLORS = ["#1f3354", "#7a2630", "#234a37", "#ece6d8", "#4f6b8a", "#2e3138", "#8a6a3b", "#5b4a6b"];

export class HttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export interface BookDto {
  id: string;
  title: string;
  author: string | null;
  format: string;
  size: number;
  coverUrl: string | null;
  spineColor: string;
  progress: number;
  finishedAt: string | null;
  /** When the reading position was last saved, for "Continue reading" (null if never read). */
  progressUpdatedAt: string | null;
  addedAt: string;
  /** Tag names (set in the library overview and the detail panel). */
  tags?: string[];
  /** The original's format when the book is read from a converted EPUB (#15); `format` is then "epub". */
  convertedFrom: string | null;
  /** The file was put into the books folder by hand, not uploaded: deleting the book leaves the file there. */
  fromFolder: boolean;
}

/** Everything the detail panel shows. */
export interface BookDetailDto extends BookDto {
  subtitle: string | null;
  series: string | null;
  seriesIndex: number | null;
  description: string | null;
  publisher: string | null;
  published: string | null;
  pageCount: number | null;
  language: string | null;
  isbn10: string | null;
  isbn13: string | null;
  subjects: string[];
  toc: TocEntry[];
  fileName: string;
  /** ETag of the stored file (content hash + version); the reader keys its cached chunks with it (#69). */
  fileEtag: string;
  sources: Sources;
  metaCheckedAt: string | null;
  /** True while a background online lookup is still due. */
  lookupPending: boolean;
  shelfIds: string[];
  /** Exact position to resume at (CFI, or "page:N" for PDFs), and which device saved it. */
  locator: string | null;
  progressDevice: string | null;
  /** Printed page numbers (PDFs, #76): where they come from and how many pages have one. */
  pageLabels: LabelSummary | null;
  /** When the converted copy was made (#15): highlights and bookmarks from before belong to the original. */
  convertedAt: string | null;
  /** A conversion waiting, running or failed (#15). */
  convertState: BookRow["convert_state"];
  convertError: string | null;
}

export type MetadataPatch = Partial<Omit<BookMeta, "isbn10">>;

export interface ShelfSuggestionDto {
  id: string;
  name: string;
  reason: string | null;
  bookIds: string[];
}

export interface ShelfDto {
  id: string;
  name: string;
  position: number;
  books: BookDto[];
}

export function toDto(b: BookRow): BookDto {
  // A converted book is described by the EPUB the reader opens (#15).
  const r = readingCopy(b);
  return {
    id: b.id,
    title: b.title,
    author: b.author,
    format: r.format,
    size: r.file_size,
    coverUrl: b.cover_key ? `/api/books/${b.id}/cover?v=${encodeURIComponent(b.updated_at)}` : null,
    spineColor: b.spine_color,
    progress: b.progress,
    finishedAt: b.finished_at,
    progressUpdatedAt: b.progress_updated_at,
    addedAt: b.added_at,
    convertedFrom: r === b ? null : b.format,
    fromFolder: !ownsFile(b),
  };
}

function rowMeta(b: BookRow): BookMeta {
  return {
    title: b.title,
    subtitle: b.subtitle,
    author: b.author,
    series: b.series,
    seriesIndex: b.series_index,
    description: b.description,
    publisher: b.publisher,
    published: b.published,
    pageCount: b.page_count,
    language: b.language,
    isbn10: b.isbn10,
    isbn13: b.isbn13,
    subjects: JSON.parse(b.subjects || "[]") as string[],
    toc: JSON.parse(b.toc || "[]") as TocEntry[],
  };
}

/** The file route's ETag: the hash of the original upload plus the file version. */
export const fileEtag = (b: Pick<BookRow, "file_hash" | "file_version">) => `"${b.file_hash}-${b.file_version}"`;

export function toDetailDto(b: BookRow, shelfIds: string[]): BookDetailDto {
  return {
    ...toDto(b),
    ...rowMeta(b),
    fileName: readingCopy(b).file_name,
    fileEtag: fileEtag(readingCopy(b)),
    sources: JSON.parse(b.meta_sources || "{}") as Sources,
    metaCheckedAt: b.meta_checked_at,
    lookupPending: false,
    shelfIds,
    locator: b.locator,
    progressDevice: b.progress_device,
    pageLabels: null,
    convertedAt: b.converted_at,
    convertState: b.convert_state,
    convertError: b.convert_error,
  };
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

const safeName = (n: string) => path.basename(n).replace(/[^\w.\- ()[\]]+/g, "_").slice(0, 180) || "book";

export interface LibraryOptions {
  /** Look books up on Open Library and Google Books. */
  online?: boolean;
  onlineOptions?: OnlineOptions;
  log?: (msg: string, err?: unknown) => void;
  /** OpenAI settings; the AI steps are skipped without an API key. */
  ai?: AiOptions;
  /** Put books on existing shelves automatically after the AI pass. */
  aiAutoShelve?: boolean;
  /** Run the background pass after uploads (off in tests, which call the steps directly). */
  background?: boolean;
  /** Files changed more recently than this are checked again before a scan imports them (default: not). */
  scanSettleMs?: number;
  /** First wait before retrying Google Books lookups that were rate limited; doubles up to an hour. Default 1 minute. */
  googleRetryMs?: number;
  /** Called for every newly indexed book (the per-book background job picks it up, #69). */
  onBookAdded?: (id: string) => void;
  /** Formats only a converter reads (DOCX, RTF...) can be imported: one is set up (#15). */
  converter?: boolean;
  /** Called after a book is deleted, to remove anything derived from it (page previews, #72). */
  onBookDeleted?: (id: string) => Promise<void> | void;
}

/** What a storage scan found (#3). */
export interface ScanResult {
  imported: number;
  /** Files whose content is already in the library (duplicates). */
  skipped: number;
  /** Files that can't be imported (DRM-protected or not the format their name says), with why. */
  rejected: { file: string; reason: string }[];
  /** Files that couldn't be read this time; they are tried again on the next scan. */
  errors: { file: string; reason: string }[];
  /** How many files were still being copied in; the next scan takes them. */
  copying?: number;
  /** Files of books the owner deleted, left out (see `deleted_books`). */
  deleted?: number;
}

/** "Recently added" covers this many days. */
const RECENT_DAYS = 30;

/** Pause between books in the background queue, to be polite to the free APIs. */
const QUEUE_GAP_MS = 1500;

export class Library {
  private queue: string[] = [];
  private queued = new Set<string>();
  private draining: Promise<void> | null = null;
  private closed = false;
  /** The scan in progress; a second request joins it instead of starting another. */
  private scanning: Promise<ScanResult> | null = null;
  /** Storage keys being uploaded right now, so a scan doesn't import them a second time. */
  private adding = new Set<string>();
  /**
   * Files a scan has already read and not imported, by key: duplicates (with their hash) and files
   * that can't be imported (with why). They aren't read again unless their size changes.
   */
  private scanSeen = new Map<string, { size: number; hash?: string; reason?: string }>();

  constructor(
    private db: Db,
    private storage: Storage,
    private opts: LibraryOptions = {},
  ) {}

  getDetail(id: string): BookDetailDto {
    const shelfIds = (this.db.prepare("SELECT shelf_id FROM shelf_books WHERE book_id = ?").all(id) as { shelf_id: string }[]).map(
      (r) => r.shelf_id,
    );
    const b = this.getBook(id);
    const pending = (!!this.opts.online && !b.meta_checked_at) || (aiEnabled(this.opts.ai) && !b.ai_checked_at);
    return { ...toDetailDto(b, shelfIds), tags: tagsOfBook(this.db, id), lookupPending: pending, pageLabels: effectiveLabels(this.db, id)?.summary ?? null };
  }

  getBook(id: string): BookRow {
    const row = this.db.prepare("SELECT * FROM books WHERE id = ?").get(id) as BookRow | undefined;
    if (!row) throw new HttpError(404, "Book not found");
    return row;
  }

  /** Everything the home page needs in one call. */
  overview(): {
    shelves: ShelfDto[];
    unshelved: BookDto[];
    /** Read-only shelves computed from reading progress and add dates, shown above the real ones. */
    virtualShelves: ShelfDto[];
    suggestions: ShelfSuggestionDto[];
    ai: boolean;
  } {
    const shelves = this.db.prepare("SELECT * FROM shelves ORDER BY position, name").all() as ShelfRow[];
    const inShelf = this.db.prepare(
      `SELECT b.* FROM books b JOIN shelf_books sb ON sb.book_id = b.id
       WHERE sb.shelf_id = ? ORDER BY sb.position, b.title COLLATE NOCASE`,
    );
    const unshelved = this.db
      .prepare(
        `SELECT * FROM books WHERE id NOT IN (SELECT book_id FROM shelf_books)
         ORDER BY added_at DESC`,
      )
      .all() as BookRow[];
    const tags = tagsByBook(this.db);
    const dto = (b: BookRow): BookDto => ({ ...toDto(b), tags: tags.get(b.id) ?? [] });
    const reading = this.db
      .prepare("SELECT * FROM books WHERE progress > 0 AND progress < 1 AND finished_at IS NULL ORDER BY updated_at DESC")
      .all() as BookRow[];
    const recent = this.db
      .prepare("SELECT * FROM books WHERE added_at >= ? ORDER BY added_at DESC LIMIT 50")
      .all(new Date(Date.now() - RECENT_DAYS * 86400_000).toISOString()) as BookRow[];
    return {
      shelves: shelves.map((s) => ({ ...s, books: (inShelf.all(s.id) as BookRow[]).map(dto) })),
      unshelved: unshelved.map(dto),
      virtualShelves: [
        { id: "virtual:reading", name: "Currently reading", position: -2, books: reading.map(dto) },
        { id: "virtual:recent", name: "Recently added", position: -1, books: recent.map(dto) },
      ],
      suggestions: this.suggestions(),
      ai: aiEnabled(this.opts.ai),
    };
  }

  async addBook(fileName: string, data: Buffer, shelfId?: string): Promise<{ book: BookDto; duplicate: boolean }> {
    // A zipped EPUB folder (an Apple Books export) becomes a real EPUB.
    const repacked = await repackEpubZip(fileName, data);
    if (repacked) ({ fileName, data } = repacked);
    const format = detectFormat(fileName, data.subarray(0, 128));
    if (!format) throw new HttpError(415, `Unsupported file type: ${fileName}`);
    if (!this.importable(format)) throw new HttpError(415, this.needsConverter(format));
    const problem = await importProblem(format, data);
    if (problem) throw new HttpError(problem.status, problem.message);
    const hash = crypto.createHash("sha256").update(data).digest("hex");
    const existing = this.db.prepare("SELECT * FROM books WHERE file_hash = ?").get(hash) as BookRow | undefined;
    if (existing) return { book: toDto(existing), duplicate: true };
    // Uploading a deleted book again is asking for it back: scans may take its file again too.
    this.db.prepare("DELETE FROM deleted_books WHERE file_hash = ?").run(hash);

    const id = crypto.randomUUID();
    const fileKey = `books/${id}/${safeName(fileName)}`;
    this.adding.add(fileKey);
    try {
      await this.storage.put(fileKey, data, CONTENT_TYPES[format]);
      return { book: await this.index(id, fileKey, fileName, data, hash, shelfId), duplicate: false };
    } finally {
      this.adding.delete(fileKey);
    }
  }

  /** Formats only the converter reads are importable only while one is set up (#15). */
  private importable = (format: string) => !isConvertOnly(format) || !!this.opts.converter;
  private needsConverter = (format: string) => `${format.toUpperCase()} files can only be added once a converter is set up (see docs/conversion.md).`;

  /** Creates the DB row (and cover) for a file already in storage. */
  private async index(id: string, fileKey: string, fileName: string, data: Buffer, hash: string, shelfId?: string) {
    const format = detectFormat(fileName, data.subarray(0, 128))!;
    const meta = await extractMeta(format, data);
    let coverKey: string | null = null;
    if (meta.cover) {
      coverKey = `covers/${id}.${meta.cover.ext}`;
      await this.storage.put(coverKey, meta.cover.data, meta.cover.contentType);
    }
    const { meta: m, sources } = fromFile(meta, titleFromFileName(fileName));
    const spine =
      (meta.cover && (await spineColorFromCover(meta.cover.data))) ||
      SPINE_COLORS[crypto.createHash("md5").update(m.title).digest()[0]! % SPINE_COLORS.length]!;
    this.db
      .prepare(
        `INSERT INTO books (id, title, author, format, file_key, file_name, file_size, file_hash, cover_key, spine_color)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, m.title, m.author, format, fileKey, path.basename(fileName), data.length, hash, coverKey, spine);
    this.saveMeta(id, m, sources);
    this.db.prepare("UPDATE books SET text_sample = ? WHERE id = ?").run(meta.sampleText ?? null, id);
    if (shelfId) this.addToShelf(shelfId, id);
    this.enqueue(id);
    this.opts.onBookAdded?.(id);
    return toDto(this.getBook(id));
  }

  /**
   * Imports supported files that are already in storage (e.g. an existing NAS folder). Runs one at a
   * time: a scan requested while one is running gets that scan's result.
   */
  scan(): Promise<ScanResult> {
    this.scanning ??= this.runScan().finally(() => (this.scanning = null));
    return this.scanning;
  }

  /** A scan that starts from now: it waits for one in progress, which may already be past a new file. */
  async scanAgain(): Promise<ScanResult> {
    await this.scanning?.catch(() => {});
    return this.scan();
  }

  /** Whether a file is still being written: it changed just now, and changes again while we wait. */
  private async stillCopying(obj: { key: string; size: number; mtimeMs?: number }): Promise<boolean> {
    const settleMs = this.opts.scanSettleMs ?? 0;
    if (!settleMs || obj.mtimeMs === undefined) return false;
    // Only the time left is waited out, so a batch of fresh files costs one wait, not one each.
    const left = Math.min(settleMs, obj.mtimeMs + settleMs - Date.now());
    if (left <= 0) return false;
    await new Promise((r) => setTimeout(r, left));
    const now = await this.storage.head(obj.key);
    return !now || now.size !== obj.size || now.mtimeMs !== obj.mtimeMs;
  }

  private async runScan(): Promise<ScanResult> {
    const known = new Set(
      (this.db.prepare("SELECT file_key FROM books").all() as { file_key: string }[]).map((r) => r.file_key),
    );
    const isKnown = this.db.prepare("SELECT 1 FROM books WHERE file_key = ?");
    const hashKnown = this.db.prepare("SELECT 1 FROM books WHERE file_hash = ?");
    // A deleted book's file: the same content, or still at the same path at the size it had (the job may have
    // rewritten it, so the hash no longer matches); an uploaded file at any size (only the app writes there).
    const hashDeleted = this.db.prepare("SELECT 1 FROM deleted_books WHERE file_hash = ?");
    const atDeletedPath = this.db.prepare("SELECT book_id, file_size FROM deleted_books WHERE file_key = ?");
    const deletedHere = (key: string, size: number) =>
      (atDeletedPath.all(key) as { book_id: string; file_size: number }[]).some((d) => d.file_size === size || ownsFile({ id: d.book_id, file_key: key }));
    const result: ScanResult = { imported: 0, skipped: 0, rejected: [], errors: [] };
    const leftOut = () => (result.deleted = (result.deleted ?? 0) + 1);
    const listed = new Set<string>();
    for await (const obj of this.storage.list("")) {
      if (this.closed) break;
      if (obj.key.startsWith("covers/") || obj.key.startsWith(CONVERTED_PREFIX) || known.has(obj.key) || !isSupported(obj.key, this.opts.converter)) continue;
      listed.add(obj.key);
      // Being uploaded right now, or added since the scan started.
      if (this.adding.has(obj.key) || isKnown.get(obj.key)) continue;
      if (deletedHere(obj.key, obj.size)) {
        leftOut();
        continue;
      }
      const seen = this.scanSeen.get(obj.key);
      if (seen?.size === obj.size) {
        if (seen.reason) {
          result.rejected.push({ file: obj.key, reason: seen.reason });
          continue;
        }
        if (seen.hash && hashKnown.get(seen.hash)) {
          result.skipped++;
          continue;
        }
        if (seen.hash && hashDeleted.get(seen.hash)) {
          leftOut();
          continue;
        }
      }
      try {
        // Still being copied in: leave it for the next scan.
        if (await this.stillCopying(obj)) {
          result.copying = (result.copying ?? 0) + 1;
          continue;
        }
        const data = await readAll((await this.storage.get(obj.key)).stream);
        if (data.length !== obj.size) {
          result.copying = (result.copying ?? 0) + 1;
          continue;
        }
        const hash = crypto.createHash("sha256").update(data).digest("hex");
        if (hashKnown.get(hash)) {
          this.scanSeen.set(obj.key, { size: obj.size, hash });
          result.skipped++;
          continue;
        }
        if (hashDeleted.get(hash)) {
          this.scanSeen.set(obj.key, { size: obj.size, hash });
          leftOut();
          continue;
        }
        const format = detectFormat(obj.key, data.subarray(0, 128));
        const problem = !format
          ? { message: "Unsupported file type" }
          : !this.importable(format)
            ? { message: this.needsConverter(format) }
            : await importProblem(format, data);
        if (problem) {
          this.scanSeen.set(obj.key, { size: obj.size, reason: problem.message });
          result.rejected.push({ file: obj.key, reason: problem.message });
          continue;
        }
        await this.index(crypto.randomUUID(), obj.key, obj.key, data, hash);
        this.scanSeen.delete(obj.key);
        result.imported++;
      } catch (e) {
        result.errors.push({ file: obj.key, reason: (e as Error).message });
      }
    }
    // Forget files that are gone from storage.
    for (const key of this.scanSeen.keys()) if (!listed.has(key)) this.scanSeen.delete(key);
    return result;
  }

  // ---------- metadata ----------

  private saveMeta(id: string, m: BookMeta, sources: Sources, checked = false): void {
    this.db
      .prepare(
        `UPDATE books SET title = ?, subtitle = ?, author = ?, series = ?, series_index = ?, description = ?,
           publisher = ?, published = ?, page_count = ?, language = ?, isbn10 = ?, isbn13 = ?,
           subjects = ?, toc = ?, meta_sources = ?,
           meta_checked_at = CASE WHEN ? THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE meta_checked_at END,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = ?`,
      )
      .run(
        m.title,
        m.subtitle,
        m.author,
        m.series,
        m.seriesIndex,
        m.description,
        m.publisher,
        m.published,
        m.pageCount,
        m.language,
        m.isbn10,
        m.isbn13,
        JSON.stringify(m.subjects),
        JSON.stringify(m.toc),
        JSON.stringify(sources),
        checked ? 1 : 0,
        id,
      );
  }

  private async putCover(id: string, data: Buffer, type: { ext: string; contentType: string }): Promise<void> {
    const old = this.getBook(id).cover_key;
    const key = `covers/${id}.${type.ext}`;
    await this.storage.put(key, data, type.contentType);
    // Deleted meanwhile (an online lookup takes a while): don't leave its cover behind.
    if (!this.db.prepare("SELECT 1 FROM books WHERE id = ?").get(id)) {
      await this.storage.delete(key).catch(() => {});
      throw new HttpError(404, "Book not found");
    }
    if (old && old !== key) await this.storage.delete(old).catch(() => {});
    const spine = await spineColorFromCover(data);
    this.db
      .prepare(
        "UPDATE books SET cover_key = ?, spine_color = COALESCE(?, spine_color), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?",
      )
      .run(key, spine, id);
  }

  /** Books from before spines matched their covers: recolour them once, in the background. */
  async recolorSpines(): Promise<number> {
    const rows = this.db
      .prepare(`SELECT id, cover_key FROM books WHERE cover_key IS NOT NULL AND spine_color IN (${SPINE_COLORS.map(() => "?").join(",")})`)
      .all(...SPINE_COLORS) as { id: string; cover_key: string }[];
    let n = 0;
    for (const r of rows) {
      if (this.closed) break;
      const data = await this.storage
        .get(r.cover_key)
        .then((o) => readAll(o.stream))
        .catch(() => null);
      const spine = data && (await spineColorFromCover(data));
      if (!spine) continue;
      this.db.prepare("UPDATE books SET spine_color = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(spine, r.id);
      n++;
    }
    return n;
  }

  /** Manual edits. Edited fields are marked as yours, so online refreshes leave them alone. */
  updateMetadata(id: string, patch: MetadataPatch): BookDetailDto {
    const b = this.getBook(id);
    const m = rowMeta(b);
    const sources = JSON.parse(b.meta_sources || "{}") as Sources;
    const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
    const num = (v: unknown) => (v === null || v === "" || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));
    for (const f of META_FIELDS) {
      if (!(f in patch)) continue;
      const v = (patch as Record<string, unknown>)[f];
      switch (f) {
        case "title":
          m.title = str(v) ?? m.title;
          break;
        case "seriesIndex":
          m.seriesIndex = num(v);
          break;
        case "pageCount":
          m.pageCount = num(v) === null ? null : Math.round(num(v)!);
          break;
        case "subjects":
          m.subjects = Array.isArray(v) ? [...new Set(v.map(str).filter((x): x is string => !!x))] : [];
          break;
        case "toc":
          m.toc = Array.isArray(v) ? (v as TocEntry[]).filter((t) => t && typeof t.title === "string" && t.title.trim()) : [];
          break;
        case "isbn13": {
          if (v === null || v === "") {
            m.isbn13 = m.isbn10 = null;
          } else {
            const isbn = parseIsbn(String(v));
            if (!isbn) throw new HttpError(400, "That ISBN doesn't look valid");
            m.isbn13 = isbn.isbn13;
            m.isbn10 = isbn.isbn10;
          }
          break;
        }
        default:
          m[f] = str(v);
      }
      sources[f] = "user";
    }
    this.saveMeta(id, m, sources);
    return this.getDetail(id);
  }

  async setUserCover(id: string, data: Buffer): Promise<BookDetailDto> {
    const b = this.getBook(id);
    const type = sniffImage(data);
    if (!type) throw new HttpError(415, "Cover must be a JPEG, PNG, GIF or WebP image");
    await this.putCover(id, data, type);
    const sources = JSON.parse(b.meta_sources || "{}") as Sources;
    sources.cover = "user";
    this.db.prepare("UPDATE books SET meta_sources = ? WHERE id = ?").run(JSON.stringify(sources), id);
    return this.getDetail(id);
  }

  /** Asks Open Library, then Google Books, and fills in whatever is missing. */
  async refreshMetadata(id: string): Promise<BookDetailDto> {
    const b = this.getBook(id);
    const m = rowMeta(b);
    const sources = JSON.parse(b.meta_sources || "{}") as Sources;
    const q: LookupQuery = {
      isbn13: m.isbn13,
      title: m.title,
      author: m.author,
    };
    const results: OnlineMeta[] = [];
    const errors: string[] = [];
    let rateLimited = false;
    for (const lookup of [openLibrary, googleBooks]) {
      const source = lookup === openLibrary ? "openlibrary" : "googlebooks";
      try {
        const r = await lookup(q, this.opts.onlineOptions);
        if (r) results.push(r);
      } catch (e) {
        errors.push((e as Error).message);
        const status = e instanceof LookupError ? e.status : "network";
        this.opts.log?.(`online lookup failed: source=${source} status=${status} book=${id}`);
        if (source === "googlebooks" && status === 429) rateLimited = true;
      }
    }
    // Remember a Google 429 so the book is looked up again later (a clean run clears the mark).
    this.db.prepare("UPDATE books SET google_retry = ? WHERE id = ?").run(rateLimited ? 1 : 0, id);
    if (rateLimited) this.scheduleGoogleRetry();
    // Only fail loudly when every source errored; "no match" is a normal outcome.
    if (!results.length && errors.length === 2) {
      this.opts.log?.(`metadata lookup failed for ${id}: ${errors.join("; ")}`);
      throw new HttpError(502, "Couldn't reach Open Library or Google Books. Try again later.");
    }
    // An ISBN match is more trustworthy than a title match, whatever the source.
    results.sort((a, z) => (a.matchedBy === z.matchedBy ? 0 : a.matchedBy === "isbn" ? -1 : 1));
    mergeOnline(m, sources, results);

    const best = results.find((r) => r.coverUrls?.length);
    const current = b.cover_key ? await this.storage.get(b.cover_key).then((o) => readAll(o.stream)).catch(() => null) : null;
    if (wantsOnlineCover(sources, current ? imageSize(current) : null, !!b.cover_key, b.format, best)) {
      for (const r of results) {
        const cover = await this.downloadCover(r.coverUrls ?? []);
        if (cover) {
          await this.putCover(id, cover.data, cover.type);
          sources.cover = r.source;
          break;
        }
      }
    }
    this.saveMeta(id, m, sources, true);
    return this.getDetail(id);
  }

  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryRound = 0;

  /** Looks up again, one at a time, every book Google Books rate limited. Stops at the next 429. Returns how many were done. */
  async retryGoogleLookups(): Promise<number> {
    const ids = (this.db.prepare("SELECT id FROM books WHERE google_retry = 1 ORDER BY added_at").all() as { id: string }[]).map((r) => r.id);
    let done = 0;
    for (const id of ids) {
      if (this.closed) break;
      try {
        await this.refreshMetadata(id);
      } catch (e) {
        if (!(e instanceof HttpError && e.statusCode === 404)) this.opts.log?.(`google retry for ${id}`, e);
      }
      // refreshMetadata clears the mark on a clean answer and sets it again on another 429.
      if (this.getBookOrNull(id)?.google_retry) break;
      done++;
      await new Promise((r) => setTimeout(r, QUEUE_GAP_MS));
    }
    return done;
  }

  private getBookOrNull(id: string): BookRow | undefined {
    return this.db.prepare("SELECT * FROM books WHERE id = ?").get(id) as BookRow | undefined;
  }

  /** Tries the rate-limited books again after a wait that doubles each time Google says no again, up to an hour. */
  private scheduleGoogleRetry(): void {
    if (this.retryTimer || this.closed || this.opts.background === false || !this.opts.online) return;
    const delay = Math.min((this.opts.googleRetryMs ?? 60_000) * 2 ** this.retryRound, 3_600_000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.retryGoogleLookups()
        .then(() => {
          const left = (this.db.prepare("SELECT COUNT(*) AS n FROM books WHERE google_retry = 1").get() as { n: number }).n;
          if (left) (this.retryRound++, this.scheduleGoogleRetry());
          else this.retryRound = 0;
        })
        .catch((e) => this.opts.log?.("google retry", e));
    }, delay);
    this.retryTimer.unref();
  }

  private async downloadCover(urls: string[]): Promise<{ data: Buffer; type: { ext: string; contentType: string } } | null> {
    const f = this.opts.onlineOptions?.fetch ?? fetch;
    for (const url of urls) {
      try {
        const res = await f(url, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) continue;
        const data = Buffer.from(await res.arrayBuffer());
        const type = sniffImage(data);
        const size = imageSize(data);
        // Skip "no image" placeholders and thumbnails too small to look good on the shelf.
        if (type && size && size.width >= 120 && size.height >= 160 && data.length > 2000) return { data, type };
      } catch {
        // try the next one
      }
    }
    return null;
  }

  /** Queues a book for the background pass: AI clean-up, online lookup, then shelf sorting. */
  enqueue(id: string): void {
    if (this.opts.background === false || (!this.opts.online && !aiEnabled(this.opts.ai)) || this.closed || this.queued.has(id)) return;
    this.queued.add(id);
    this.queue.push(id);
    this.draining ??= this.drain().finally(() => (this.draining = null));
  }

  private async drain(): Promise<void> {
    while (this.queue.length && !this.closed) {
      const id = this.queue.shift()!;
      this.queued.delete(id);
      try {
        await this.reextractIfNeeded(id);
        await this.aiPass(id).catch((e) => this.opts.log?.(`AI metadata for ${id}`, e));
        if (this.opts.online && !this.getBook(id).meta_checked_at) await this.refreshMetadata(id);
        await this.autoShelve(id).catch((e) => this.opts.log?.(`AI shelving for ${id}`, e));
      } catch (e) {
        if (!(e instanceof HttpError && e.statusCode === 404)) this.opts.log?.(`metadata for ${id}`, e);
      }
      await new Promise((r) => setTimeout(r, QUEUE_GAP_MS));
    }
  }

  /** Books indexed before rich metadata existed only have a title and author: read their file again. */
  private async reextractIfNeeded(id: string): Promise<void> {
    const b = this.getBook(id);
    const needSample = aiEnabled(this.opts.ai) && !b.ai_checked_at && b.text_sample === null;
    if (b.meta_sources !== "{}" && !needSample) return;
    const data = await readAll((await this.storage.get(b.file_key)).stream);
    const meta = await extractMeta(b.format, data);
    // An empty string marks "looked, found no text", so the file isn't read again.
    this.db.prepare("UPDATE books SET text_sample = ? WHERE id = ?").run(meta.sampleText ?? "", id);
    if (b.meta_sources !== "{}") return;
    const { meta: m, sources } = fromFile(meta, b.title);
    if (meta.cover && !b.cover_key) await this.putCover(id, meta.cover.data, meta.cover);
    if (!meta.cover && b.cover_key) sources.cover = "file";
    this.saveMeta(id, m, sources);
  }

  // ---------- AI ----------

  /** Has the AI read the opening pages and clean up the title, author and other fields. */
  async aiPass(id: string, force = false): Promise<boolean> {
    const ai = this.opts.ai;
    if (!aiEnabled(ai)) return false;
    const b = this.getBook(id);
    if (b.ai_checked_at && !force) return false;
    const m = rowMeta(b);
    const sources = JSON.parse(b.meta_sources || "{}") as Sources;
    const embedded = Object.fromEntries(
      (["title", "subtitle", "author", "series", "publisher", "published", "language", "isbn13"] as const)
        .filter((f) => m[f] != null && sources[f] !== "filename")
        .map((f) => [f, m[f]]),
    );
    const result = await aiMetadata(ai, { fileName: b.file_name, format: b.format, embedded, sampleText: b.text_sample });
    if (result) {
      mergeAi(m, sources, result);
      this.saveMeta(id, m, sources);
    }
    this.db.prepare("UPDATE books SET ai_checked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(id);
    return true;
  }

  /** After upload: a book that landed on no shelf gets placed (or a new shelf suggested). */
  private async autoShelve(id: string): Promise<void> {
    if (!aiEnabled(this.opts.ai) || !this.opts.aiAutoShelve) return;
    const onShelf = this.db.prepare("SELECT 1 FROM shelf_books WHERE book_id = ?").get(id);
    if (onShelf) return;
    await this.sortBooks([id]);
  }

  /**
   * Asks the AI where books belong. Unshelved books are placed on matching existing shelves;
   * themes no shelf covers come back as suggestions for you to accept or dismiss.
   */
  async sortBooks(ids?: string[]): Promise<{ placed: number; suggestions: ShelfSuggestionDto[] }> {
    if (!aiEnabled(this.opts.ai)) throw new HttpError(400, "AI isn't set up: add OPENAI_API_KEY to the server's .env");
    const targets = ids
      ? ids
      : (this.db.prepare("SELECT id FROM books WHERE id NOT IN (SELECT book_id FROM shelf_books) ORDER BY added_at").all() as { id: string }[]).map(
          (r) => r.id,
        );
    const shelves = this.db.prepare("SELECT * FROM shelves ORDER BY position").all() as ShelfRow[];
    const examples = this.db.prepare(
      `SELECT b.title FROM books b JOIN shelf_books sb ON sb.book_id = b.id WHERE sb.shelf_id = ? ORDER BY sb.position LIMIT 8`,
    );
    const avoid = (this.db.prepare("SELECT name FROM shelf_suggestions").all() as { name: string }[]).map((r) => r.name);
    let placed = 0;
    // Batches keep each request small.
    for (let i = 0; i < targets.length; i += 30) {
      const books = targets.slice(i, i + 30).map((id) => {
        const b = this.getBook(id);
        return { id, title: b.title, author: b.author, subjects: JSON.parse(b.subjects || "[]") as string[], description: b.description };
      });
      const res = await aiSortShelves(this.opts.ai, {
        shelves: shelves.map((s) => ({ id: s.id, name: s.name, examples: (examples.all(s.id) as { title: string }[]).map((r) => r.title) })),
        books,
        avoidNames: avoid,
      });
      if (!res) break;
      this.db.transaction(() => {
        for (const a of res.assignments) {
          const unshelved = !this.db.prepare("SELECT 1 FROM shelf_books WHERE book_id = ?").get(a.bookId);
          if (!unshelved || !a.shelfIds.length) continue;
          for (const s of a.shelfIds) this.addToShelf(s, a.bookId);
          placed++;
        }
        for (const n of res.newShelves) this.addSuggestion(n.name, n.reason, n.bookIds);
      })();
      avoid.push(...res.newShelves.map((n) => n.name));
    }
    return { placed, suggestions: this.suggestions() };
  }

  private addSuggestion(name: string, reason: string, bookIds: string[]): void {
    const key = name.trim().toLowerCase();
    if ((this.db.prepare("SELECT 1 FROM shelves WHERE lower(name) = ?").get(key))) return;
    const existing = this.db.prepare("SELECT * FROM shelf_suggestions WHERE lower(name) = ?").get(key) as ShelfSuggestionRow | undefined;
    if (existing) {
      if (existing.status !== "open") return; // dismissed or already accepted: don't bring it back
      const merged = [...new Set([...(JSON.parse(existing.book_ids) as string[]), ...bookIds])];
      this.db.prepare("UPDATE shelf_suggestions SET book_ids = ? WHERE id = ?").run(JSON.stringify(merged), existing.id);
      return;
    }
    this.db
      .prepare("INSERT INTO shelf_suggestions (id, name, book_ids, reason) VALUES (?, ?, ?, ?)")
      .run(crypto.randomUUID(), name.trim(), JSON.stringify(bookIds), reason || null);
  }

  // ---------- Chat ----------

  /**
   * Asks the AI librarian about the library. It answers and may propose changes (moves, new
   * shelves…), returned with real ids for you to confirm one by one; nothing changes here.
   */
  async chat(messages: { role: "user" | "assistant"; content: string }[]): Promise<{ reply: string; actions: ChatAction[] }> {
    if (!aiEnabled(this.opts.ai)) throw new HttpError(400, "Add an OpenAI API key to the server to chat with the librarian");
    const shelves = this.db.prepare("SELECT * FROM shelves ORDER BY position").all() as ShelfRow[];
    const books = this.db.prepare("SELECT * FROM books ORDER BY title COLLATE NOCASE").all() as BookRow[];
    const onShelves = new Map<string, string[]>();
    for (const r of this.db.prepare("SELECT shelf_id, book_id FROM shelf_books").all() as { shelf_id: string; book_id: string }[]) {
      onShelves.set(r.book_id, [...(onShelves.get(r.book_id) ?? []), r.shelf_id]);
    }
    // Short ids keep the prompt small; they're mapped back below.
    const shelfShort = new Map(shelves.map((sh, i) => [sh.id, `s${i + 1}`]));
    const shelfLong = new Map(shelves.map((sh, i) => [`s${i + 1}`, sh.id]));
    const bookLong = new Map(books.map((b, i) => [`b${i + 1}`, b.id]));
    const catalog = books
      .map((b, i) => {
        const m = rowMeta(b);
        const read = b.finished_at ? "finished" : b.progress > 0 ? `${Math.round(b.progress * 100)}% read` : "unread";
        return [
          `b${i + 1}`,
          m.title + (m.subtitle ? `: ${m.subtitle}` : ""),
          m.author ?? "unknown author",
          m.series ? `series: ${m.series}${m.seriesIndex ? ` #${m.seriesIndex}` : ""}` : "",
          m.published ? m.published.slice(0, 4) : "",
          m.subjects.length ? `subjects: ${m.subjects.slice(0, 4).join(", ")}` : "",
          `shelves: ${(onShelves.get(b.id) ?? []).map((x) => shelfShort.get(x)).join(", ") || "none"}`,
          read,
        ]
          .filter(Boolean)
          .join(" | ");
      })
      .join("\n");
    const res = await aiChat(this.opts.ai, {
      catalog,
      shelves: shelves.map((sh) => `${shelfShort.get(sh.id)} | ${sh.name}`).join("\n"),
      messages: messages.slice(-12).map((m) => ({ role: m.role, content: m.content.slice(0, 2000) })),
    });
    if (!res) throw new HttpError(503, "The librarian isn't available");
    const actions: ChatAction[] = [];
    for (const a of res.actions) {
      const bookIds = a.bookIds.map((x) => bookLong.get(x)).filter((x): x is string => !!x);
      const shelfId = a.shelfId ? (shelfLong.get(a.shelfId) ?? null) : null;
      const fromShelfId = a.fromShelfId ? (shelfLong.get(a.fromShelfId) ?? null) : null;
      const action = { ...a, bookIds, shelfId, fromShelfId };
      try {
        this.checkAction(action);
        actions.push(action);
      } catch {
        // Drop anything that doesn't fit the library (unknown ids, missing names).
      }
    }
    return { reply: res.reply, actions };
  }

  private checkAction(a: ChatAction): void {
    const bad = (msg: string) => new HttpError(400, msg);
    if (!CHAT_ACTIONS.includes(a.type)) throw bad("Unknown action");
    const shelf = (id: string | null) => !!id && !!this.db.prepare("SELECT 1 FROM shelves WHERE id = ?").get(id);
    for (const id of a.bookIds) this.getBook(id);
    const needBooks = ["move_books", "add_to_shelf", "remove_from_shelf", "open_book"].includes(a.type);
    if (needBooks && a.bookIds.length === 0) throw bad("No books given");
    if ((a.type === "move_books" || a.type === "add_to_shelf") && !shelf(a.shelfId)) throw bad("Shelf not found");
    if (a.type === "move_books" && a.fromShelfId && !shelf(a.fromShelfId)) throw bad("Shelf not found");
    if (a.type === "remove_from_shelf" && !shelf(a.fromShelfId)) throw bad("Shelf not found");
    if ((a.type === "rename_shelf" || a.type === "delete_shelf") && !shelf(a.shelfId)) throw bad("Shelf not found");
    if ((a.type === "create_shelf" || a.type === "rename_shelf") && !a.name?.trim()) throw bad("A shelf needs a name");
  }

  /** Carries out one change the librarian proposed, once you've confirmed it. */
  applyChatAction(a: ChatAction): { ok: true; openBookId?: string; shelfId?: string } {
    this.checkAction(a);
    switch (a.type) {
      case "move_books":
        this.moveBooks(a.bookIds, a.shelfId, a.fromShelfId);
        return { ok: true, shelfId: a.shelfId! };
      case "add_to_shelf":
        this.moveBooks(a.bookIds, a.shelfId, null);
        return { ok: true, shelfId: a.shelfId! };
      case "remove_from_shelf":
        this.moveBooks(a.bookIds, null, a.fromShelfId);
        return { ok: true };
      case "create_shelf": {
        const sh = this.createShelf(a.name!);
        if (a.bookIds.length) this.moveBooks(a.bookIds, sh.id, null);
        return { ok: true, shelfId: sh.id };
      }
      case "rename_shelf":
        this.updateShelf(a.shelfId!, { name: a.name! });
        return { ok: true, shelfId: a.shelfId! };
      case "delete_shelf":
        this.deleteShelf(a.shelfId!);
        return { ok: true };
      case "open_book":
        return { ok: true, openBookId: a.bookIds[0] };
    }
  }

  suggestions(): ShelfSuggestionDto[] {
    const rows = this.db.prepare("SELECT * FROM shelf_suggestions WHERE status = 'open' ORDER BY created_at").all() as ShelfSuggestionRow[];
    const exists = this.db.prepare("SELECT 1 FROM books WHERE id = ?");
    return rows
      .map((r) => ({ id: r.id, name: r.name, reason: r.reason, bookIds: (JSON.parse(r.book_ids) as string[]).filter((b) => exists.get(b)) }))
      .filter((r) => r.bookIds.length > 0);
  }

  /** Creates the suggested shelf (optionally renamed) and puts its books on it. */
  acceptSuggestion(id: string, name?: string): ShelfRow {
    const row = this.db.prepare("SELECT * FROM shelf_suggestions WHERE id = ? AND status = 'open'").get(id) as ShelfSuggestionRow | undefined;
    if (!row) throw new HttpError(404, "Suggestion not found");
    return this.db.transaction(() => {
      const shelf = this.createShelf(name?.trim() || row.name);
      for (const b of JSON.parse(row.book_ids) as string[]) if (this.db.prepare("SELECT 1 FROM books WHERE id = ?").get(b)) this.addToShelf(shelf.id, b);
      this.db.prepare("UPDATE shelf_suggestions SET status = 'accepted' WHERE id = ?").run(id);
      return shelf;
    })();
  }

  dismissSuggestion(id: string): void {
    const res = this.db.prepare("UPDATE shelf_suggestions SET status = 'dismissed' WHERE id = ? AND status = 'open'").run(id);
    if (res.changes === 0) throw new HttpError(404, "Suggestion not found");
  }

  /**
   * Clears junk that came from files before the filter existed (e.g. a watermark as the author),
   * and marks those books to be looked up again.
   */
  cleanJunk(): number {
    let fixed = 0;
    for (const b of this.db.prepare("SELECT * FROM books").all() as BookRow[]) {
      const sources = JSON.parse(b.meta_sources || "{}") as Sources;
      const m = rowMeta(b);
      let dirty = false;
      for (const f of ["title", "author", "publisher"] as const) {
        const src = sources[f];
        // Books added before sources were tracked have none: treat them like file metadata.
        if ((!src || src === "file" || src === "filename" || src === "ai") && isJunkMeta(m[f])) {
          if (f === "title") {
            m.title = titleFromFileName(b.file_name);
            sources.title = "filename";
          } else {
            m[f] = null;
            delete sources[f];
          }
          dirty = true;
        }
      }
      if (!dirty) continue;
      this.saveMeta(b.id, m, sources);
      this.db.prepare("UPDATE books SET meta_checked_at = NULL, ai_checked_at = NULL WHERE id = ?").run(b.id);
      fixed++;
    }
    if (fixed) this.opts.log?.(`cleared junk metadata on ${fixed} book(s); looking them up again`);
    return fixed;
  }

  /**
   * Books stored as comics that are really zipped EPUB folders (Apple Books exports, from
   * before uploads were repacked): repack them and read their metadata again. Your edits stay.
   */
  async repackStored(): Promise<number> {
    let fixed = 0;
    for (const b of this.db.prepare("SELECT * FROM books WHERE format = 'cbz'").all() as BookRow[]) {
      try {
        const r = await repackEpubZip(b.file_name, await readAll((await this.storage.get(b.file_key)).stream));
        if (!r) continue;
        const key = `books/${b.id}/${safeName(r.fileName)}`;
        await this.storage.put(key, r.data, CONTENT_TYPES.epub);
        const hash = crypto.createHash("sha256").update(r.data).digest("hex");
        this.db
          .prepare("UPDATE books SET format = 'epub', file_key = ?, file_name = ?, file_size = ?, file_hash = ? WHERE id = ?")
          .run(key, r.fileName, r.data.length, hash, b.id);
        if (key !== b.file_key) await this.storage.delete(b.file_key).catch(() => {});

        const meta = await extractMeta("epub", r.data);
        const before = JSON.parse(b.meta_sources || "{}") as Sources;
        const old = rowMeta(b);
        const { meta: m, sources } = fromFile(meta, titleFromFileName(r.fileName));
        for (const f of META_FIELDS) {
          if (before[f] !== "user") continue;
          (m as unknown as Record<string, unknown>)[f] = old[f];
          sources[f] = "user";
        }
        if (before.cover === "user") sources.cover = "user";
        else if (meta.cover) await this.putCover(b.id, meta.cover.data, meta.cover);
        this.saveMeta(b.id, m, sources);
        this.db
          .prepare("UPDATE books SET text_sample = ?, meta_checked_at = NULL, ai_checked_at = NULL WHERE id = ?")
          .run(meta.sampleText ?? null, b.id);
        fixed++;
      } catch (e) {
        this.opts.log?.(`repacking ${b.id}`, e);
      }
    }
    if (fixed) this.opts.log?.(`repacked ${fixed} zipped EPUB folder(s) stored as comics`);
    return fixed;
  }

  /** Books without a page count (most EPUBs and comics before #44): read it from the file. */
  async fillPageCounts(): Promise<number> {
    let filled = 0;
    const rows = this.db
      .prepare("SELECT * FROM books WHERE page_count IS NULL AND format IN ('epub', 'cbz', 'pdf')")
      .all() as BookRow[];
    for (const b of rows) {
      try {
        const sources = JSON.parse(b.meta_sources || "{}") as Sources;
        if (sources.pageCount === "user") continue;
        const meta = await extractMeta(b.format, await readAll((await this.storage.get(b.file_key)).stream));
        if (!meta.pageCount) continue;
        sources.pageCount = meta.pageCountEstimated ? "estimate" : "file";
        this.db.prepare("UPDATE books SET page_count = ?, meta_sources = ? WHERE id = ?").run(meta.pageCount, JSON.stringify(sources), b.id);
        filled++;
      } catch (e) {
        this.opts.log?.(`page count for ${b.id}`, e);
      }
    }
    if (filled) this.opts.log?.(`filled in page counts for ${filled} book(s)`);
    return filled;
  }

  /** On startup: pick up every book that still needs an online lookup or AI pass. */
  async resumeQueue(): Promise<void> {
    await this.repackStored().catch((e) => this.opts.log?.("repacking stored books", e));
    await this.fillPageCounts().catch((e) => this.opts.log?.("filling page counts", e));
    this.cleanJunk();
    void this.recolorSpines().catch((e) => this.opts.log?.("recolouring spines", e));
    const ai = aiEnabled(this.opts.ai);
    const ids = this.db
      .prepare(
        `SELECT id FROM books WHERE (? AND meta_checked_at IS NULL) OR (? AND ai_checked_at IS NULL) ORDER BY added_at`,
      )
      .all(this.opts.online ? 1 : 0, ai ? 1 : 0) as { id: string }[];
    for (const { id } of ids) this.enqueue(id);
    // With a key the quota is much higher, so books Google turned away earlier are worth another go now.
    if (this.opts.online && this.opts.onlineOptions?.googleBooksKey && this.opts.background !== false) {
      void this.retryGoogleLookups().catch((e) => this.opts.log?.("google retry at startup", e));
    }
  }

  close(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.closed = true;
    this.queue = [];
  }

  /**
   * Deletes a book: its row and everything tied to it (highlights, notes, bookmarks, tags, shelf places, search
   * text, page numbers, job records: foreign keys and triggers), its cover, converted copy and previews.
   * The book file itself is deleted only when the app made it (an upload, see `ownsFile`); a file found in the
   * books folder stays where the owner put it. Either way the book is remembered as deleted, so a scan
   * doesn't bring it back. Returns whether the file was deleted.
   */
  async deleteBook(id: string): Promise<{ fileDeleted: boolean }> {
    const b = this.getBook(id);
    const fileDeleted = ownsFile(b);
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO deleted_books (file_hash, file_key, file_size, book_id, title) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(file_hash) DO UPDATE SET file_key = excluded.file_key, file_size = excluded.file_size,
             book_id = excluded.book_id, title = excluded.title, deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
        )
        .run(b.file_hash, b.file_key, b.file_size, b.id, b.title);
      this.db.prepare("DELETE FROM books WHERE id = ?").run(id);
      // Suggested shelves list their books in JSON, out of reach of the foreign keys.
      const suggestions = this.db.prepare("SELECT id, book_ids FROM shelf_suggestions WHERE instr(book_ids, ?) > 0").all(id) as ShelfSuggestionRow[];
      for (const s of suggestions) {
        const ids = (JSON.parse(s.book_ids) as string[]).filter((x) => x !== id);
        this.db.prepare("UPDATE shelf_suggestions SET book_ids = ? WHERE id = ?").run(JSON.stringify(ids), s.id);
      }
    })();
    this.queue = this.queue.filter((q) => q !== id);
    this.queued.delete(id);
    // The row is gone, so a file that can't be removed now is only left over, never shown again.
    const remove = (key: string) => this.storage.delete(key).catch((e) => this.opts.log?.(`removing ${key}`, e));
    if (fileDeleted) {
      await remove(b.file_key);
      // An upload's folder held only its file: don't leave the empty folder behind.
      await this.storage.removeEmptyFolder?.(`books/${b.id}`).catch((e) => this.opts.log?.(`removing books/${b.id}`, e));
    }
    if (b.cover_key) await remove(b.cover_key);
    if (b.converted_key) await remove(b.converted_key);
    await Promise.resolve(this.opts.onBookDeleted?.(id)).catch((e) => this.opts.log?.("removing derived files", e));
    return { fileDeleted };
  }

  /**
   * Save where the reader is (#7). The most recent write wins: `at` is the client's own time for the
   * write (so a position queued offline and sent later doesn't overwrite a newer one), capped at the
   * server's clock so a fast client clock can't win forever. An older write is ignored.
   * A write without a locator clears the stored one: it would no longer match the new progress.
   */
  setProgress(id: string, progress: number, opts: { locator?: string | null; device?: string | null; at?: string | null } = {}): BookDto {
    const b = this.getBook(id);
    const p = Math.min(1, Math.max(0, progress));
    const nowMs = Date.now();
    const clientMs = opts.at ? Date.parse(opts.at) : NaN;
    const at = new Date(Number.isFinite(clientMs) ? Math.min(clientMs, nowMs) : nowMs).toISOString();
    if (b.progress_updated_at && at < b.progress_updated_at) return toDto(b);
    const locator = typeof opts.locator === "string" && opts.locator.length > 0 && opts.locator.length <= 4000 ? opts.locator : null;
    const device = typeof opts.device === "string" && opts.device.trim() ? opts.device.trim().slice(0, 60) : null;
    this.db
      .prepare(
        `UPDATE books SET progress = ?,
           finished_at = CASE WHEN ? >= 1 THEN COALESCE(finished_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')) ELSE NULL END,
           locator = ?, progress_updated_at = ?, progress_device = ?,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = ?`,
      )
      .run(p, p, locator, at, device, id);
    return toDto(this.getBook(id));
  }

  /** Mark a book finished (progress 100%, keeps the position) or unread (back to the start). */
  setFinished(id: string, finished: boolean, device?: string | null): BookDto {
    const b = this.getBook(id);
    const dev = typeof device === "string" && device.trim() ? device.trim().slice(0, 60) : null;
    this.db
      .prepare(
        `UPDATE books SET progress = ?,
           finished_at = ${finished ? "COALESCE(finished_at, strftime('%Y-%m-%dT%H:%M:%fZ','now'))" : "NULL"},
           locator = ?, progress_updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), progress_device = ?,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = ?`,
      )
      .run(finished ? 1 : 0, finished ? b.locator : null, dev, id);
    return toDto(this.getBook(id));
  }

  createShelf(name: string): ShelfRow {
    const id = crypto.randomUUID();
    const pos = (this.db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS p FROM shelves").get() as { p: number }).p;
    this.db.prepare("INSERT INTO shelves (id, name, position) VALUES (?, ?, ?)").run(id, name.trim(), pos);
    return { id, name: name.trim(), position: pos };
  }

  updateShelf(id: string, patch: { name?: string; position?: number }): void {
    const res = this.db
      .prepare("UPDATE shelves SET name = COALESCE(?, name), position = COALESCE(?, position) WHERE id = ?")
      .run(patch.name?.trim() ?? null, patch.position ?? null, id);
    if (res.changes === 0) throw new HttpError(404, "Shelf not found");
  }

  /** Puts shelves in the given order (ids not listed keep their place after these). */
  reorderShelves(ids: string[]): void {
    const set = this.db.prepare("UPDATE shelves SET position = ? WHERE id = ?");
    this.db.transaction(() => ids.forEach((id, i) => set.run(i, id)))();
  }

  /** Moves books onto a shelf; from a given shelf (a move) or from none (an add). null target = take off `from`. */
  moveBooks(bookIds: string[], toShelfId: string | null, fromShelfId: string | null, position?: number): void {
    if (toShelfId && !this.db.prepare("SELECT 1 FROM shelves WHERE id = ?").get(toShelfId)) throw new HttpError(404, "Shelf not found");
    this.db.transaction(() => {
      for (const id of bookIds) {
        this.getBook(id);
        if (fromShelfId && fromShelfId !== toShelfId) this.db.prepare("DELETE FROM shelf_books WHERE shelf_id = ? AND book_id = ?").run(fromShelfId, id);
        if (toShelfId) this.addToShelf(toShelfId, id);
      }
      if (toShelfId && position !== undefined) this.placeAt(toShelfId, bookIds, position);
    })();
  }

  /** Puts books at an index (0 = first) within a shelf's manual order; the other books keep their order. */
  private placeAt(shelfId: string, bookIds: string[], position: number): void {
    const order = (
      this.db.prepare("SELECT book_id FROM shelf_books WHERE shelf_id = ? ORDER BY position, book_id").all(shelfId) as { book_id: string }[]
    ).map((r) => r.book_id);
    const moving = new Set(bookIds);
    const rest = order.filter((id) => !moving.has(id));
    // The index counts books other than the ones being moved, so "before the 3rd book" is stable.
    rest.splice(Math.min(Math.max(0, Math.floor(position)), rest.length), 0, ...bookIds.filter((id) => order.includes(id)));
    const set = this.db.prepare("UPDATE shelf_books SET position = ? WHERE shelf_id = ? AND book_id = ?");
    rest.forEach((id, i) => set.run(i, shelfId, id));
  }

  deleteShelf(id: string): void {
    this.db.prepare("DELETE FROM shelves WHERE id = ?").run(id);
  }

  addToShelf(shelfId: string, bookId: string): void {
    const pos = (
      this.db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS p FROM shelf_books WHERE shelf_id = ?").get(shelfId) as {
        p: number;
      }
    ).p;
    this.db.prepare("INSERT OR IGNORE INTO shelf_books (shelf_id, book_id, position) VALUES (?, ?, ?)").run(shelfId, bookId, pos);
  }

  /** Replaces the set of shelves a book is on. */
  setBookShelves(bookId: string, shelfIds: string[]): void {
    this.getBook(bookId);
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM shelf_books WHERE book_id = ? AND shelf_id NOT IN (SELECT value FROM json_each(?))").run(
        bookId,
        JSON.stringify(shelfIds),
      );
      for (const s of shelfIds) this.addToShelf(s, bookId);
    })();
  }
}
