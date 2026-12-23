import type { FastifyInstance } from "fastify";
import { COLORS, toAnnotation, type Annotation, type Row } from "./annotations.js";
import type { BookRow, Db } from "./db.js";
import type { TocEntry } from "./formats/index.js";
import { toDto, type BookDto } from "./library.js";
import { sectionLabel } from "./sectionText.js";
import { tagsByBook } from "./tags.js";

/** "pri co" becomes `"pri"* "co"*`: every word must match, the last (any) as a prefix, so it works as you type. */
export function ftsQuery(q: string): string | null {
  const words = q.normalize("NFKC").match(/[\p{L}\p{N}]+/gu);
  return words?.length ? words.slice(0, 12).map((w) => `"${w}"*`).join(" ") : null;
}

export type ReadStatus = "unread" | "reading" | "finished";
const STATUS_SQL: Record<ReadStatus, string> = {
  unread: "b.progress = 0 AND b.finished_at IS NULL",
  reading: "b.progress > 0 AND b.progress < 1 AND b.finished_at IS NULL",
  finished: "b.finished_at IS NOT NULL",
};

export interface NoteHit {
  annotation: Annotation;
  /** `convertedAt`: the book is read from a converted copy made then (#15); older highlights belong to the original. */
  book: Pick<BookDto, "id" | "title" | "author" | "coverUrl" | "spineColor"> & { convertedAt: string | null };
}

export function searchBooks(db: Db, opts: { q?: string; format?: string; status?: string; limit?: number }): BookDto[] {
  const where: string[] = [];
  const params: unknown[] = [];
  const match = opts.q ? ftsQuery(opts.q) : null;
  if (opts.format) (where.push("b.format = ?"), params.push(opts.format.toLowerCase()));
  if (opts.status && opts.status in STATUS_SQL) where.push(STATUS_SQL[opts.status as ReadStatus]);
  const filter = where.length ? ` AND ${where.join(" AND ")}` : "";
  const limit = Math.min(opts.limit ?? 200, 500);
  let rows: BookRow[];
  if (opts.q && !match) return [];
  if (match) {
    // Title counts most, then authors, series, tags, shelves, subtitle, description.
    rows = db
      .prepare(
        `SELECT b.* FROM book_search s JOIN books b ON b.id = s.book_id
         WHERE book_search MATCH ?${filter}
         ORDER BY bm25(book_search, 0, 10, 3, 6, 4, 4, 2, 1) LIMIT ?`,
      )
      .all(match, ...params, limit) as BookRow[];
  } else {
    rows = db
      .prepare(`SELECT b.* FROM books b WHERE 1 = 1${filter} ORDER BY b.added_at DESC LIMIT ?`)
      .all(...params, limit) as BookRow[];
  }
  const tags = tagsByBook(db);
  return rows.map((b) => ({ ...toDto(b), tags: tags.get(b.id) ?? [] }));
}

/** Highlights with their book, optionally narrowed by a text search, a colour or one book. */
export function searchNotes(db: Db, opts: { q?: string; color?: string; bookId?: string; limit?: number }): NoteHit[] {
  const where = ["a.kind = 'highlight'", "a.deleted_at IS NULL"];
  const params: unknown[] = [];
  if (opts.color && (COLORS as readonly string[]).includes(opts.color)) (where.push("a.color = ?"), params.push(opts.color));
  if (opts.bookId) (where.push("a.book_id = ?"), params.push(opts.bookId));
  const match = opts.q ? ftsQuery(opts.q) : null;
  if (opts.q && !match) return [];
  const limit = Math.min(opts.limit ?? 500, 1000);
  const rows = (
    match
      ? db
          .prepare(
            `SELECT a.*, b.title AS b_title, b.author AS b_author, b.cover_key, b.updated_at AS b_updated, b.spine_color, b.converted_at AS b_converted
             FROM annotation_search s JOIN annotations a ON a.id = s.annotation_id JOIN books b ON b.id = a.book_id
             WHERE annotation_search MATCH ? AND ${where.join(" AND ")} ORDER BY bm25(annotation_search, 0, 0, 1, 2) LIMIT ?`,
          )
          .all(match, ...params, limit)
      : db
          .prepare(
            `SELECT a.*, b.title AS b_title, b.author AS b_author, b.cover_key, b.updated_at AS b_updated, b.spine_color, b.converted_at AS b_converted
             FROM annotations a JOIN books b ON b.id = a.book_id
             WHERE ${where.join(" AND ")} ORDER BY b.title COLLATE NOCASE, a.fraction, a.created_at LIMIT ?`,
          )
          .all(...params, limit)
  ) as (Row & { b_title: string; b_author: string | null; cover_key: string | null; b_updated: string; spine_color: string; b_converted: string | null })[];
  return rows.map((r) => ({
    annotation: toAnnotation(r),
    book: {
      id: r.book_id,
      title: r.b_title,
      author: r.b_author,
      coverUrl: r.cover_key ? `/api/books/${r.book_id}/cover?v=${encodeURIComponent(r.b_updated)}` : null,
      spineColor: r.spine_color,
      convertedAt: r.b_converted,
    },
  }));
}

/** "fast fox" as one FTS5 phrase whose last word may be a prefix: the words together, in order. */
export function ftsPhrase(q: string): string | null {
  const words = q.normalize("NFKC").match(/[\p{L}\p{N}]+/gu);
  return words && words.length > 1 ? `"${words.slice(0, 12).join(" ")}"*` : null;
}

/** A page hit: the text before, the match itself and the text after (FTS5 marks the match with \u0001 \u0002). */
export interface PageHit {
  page: number;
  pre: string;
  match: string;
  post: string;
}

const SNIPPET = "snippet(page_text, 2, char(1), char(2), '…', 16)";
const toPageHit = (page: number, snippet: string): PageHit => {
  const [pre = "", rest = ""] = snippet.split("\u0001", 2);
  const [match = "", post = ""] = rest.split("\u0002", 2);
  return { page, pre, match, post: post.replace(/[\u0001\u0002]/g, "") };
};

/**
 * Whether a book's page text is ready: "pending" until the job has extracted it (the reader then
 * searches in the browser), "none" for a PDF without a text layer (a scan).
 */
export function pageTextState(db: Db, bookId: string): "ready" | "pending" | "none" {
  const s = db.prepare("SELECT with_text FROM page_text_status WHERE book_id = ?").get(bookId) as { with_text: number } | undefined;
  return !s ? "pending" : s.with_text ? "ready" : "none";
}

/** Pages of one book with the phrase, else with every word, best first. */
export function searchPages(db: Db, bookId: string, q: string, limit = 100): PageHit[] {
  const run = (match: string) =>
    (
      db
        .prepare(`SELECT CAST(page AS INTEGER) AS page, ${SNIPPET} AS snip FROM page_text WHERE page_text MATCH ? AND book_id = ? ORDER BY rank LIMIT ?`)
        .all(match, bookId, Math.min(limit, 300)) as { page: number; snip: string }[]
    ).map((r) => toPageHit(r.page, r.snip));
  const all = ftsQuery(q);
  if (!all) return [];
  // The phrase as typed comes first (what a reader looking for a passage means); with none, every word anywhere on the page.
  const phrase = ftsPhrase(q);
  const exact = phrase ? run(phrase) : [];
  return exact.length ? exact : run(all);
}

/** Most sections returned for one EPUB: the reader loads exactly these, so they are not cut to the best few. */
const MAX_SECTION_HITS = 10_000;

/** A hit in an EPUB: `page` is the section index (foliate's book.sections), `chapter` what to call it. */
export interface SectionHit extends PageHit {
  chapter: string;
}

/** Labels for an EPUB's sections, from its TOC and the section paths the job stored. */
function sectionLabeler(db: Db, bookId: string): { label: (i: number) => string; href: (i: number) => string | undefined } {
  const r = db
    .prepare("SELECT b.toc, s.sections FROM books b LEFT JOIN page_text_status s ON s.book_id = b.id WHERE b.id = ?")
    .get(bookId) as { toc: string | null; sections: string | null } | undefined;
  let toc: TocEntry[] = [];
  let hrefs: (string | null)[] = [];
  try {
    toc = JSON.parse(r?.toc || "[]") as TocEntry[];
    hrefs = JSON.parse(r?.sections || "[]") as (string | null)[];
  } catch {
    /* labels fall back to "Section N" */
  }
  return { label: (i) => sectionLabel(toc, hrefs, i), href: (i) => hrefs[i] ?? undefined };
}

/** Characters of context either side of a match in an excerpt made here. */
const CONTEXT_CHARS = 60;
const WORD = "[\\p{L}\\p{N}]";

/**
 * An excerpt around the first place the query's words occur (as a phrase, else the first word), found with a
 * regular expression instead of FTS5's snippet(). snippet() scores every occurrence in the row, which costs
 * about 35 ms on a 120 KB chapter for a common word; this stops at the first. Null when nothing is found that
 * way (e.g. the text has accents the query doesn't), and the caller then falls back to snippet().
 */
export function excerpt(text: string, q: string): Omit<PageHit, "page"> | null {
  const words = q.normalize("NFKC").match(/[\p{L}\p{N}]+/gu)?.slice(0, 12);
  if (!words) return null;
  const find = (ws: string[]) => new RegExp(`(?<!${WORD})${ws.join(`[^\\p{L}\\p{N}]+`)}${WORD}*`, "iu").exec(text);
  const m = find(words) ?? (words.length > 1 ? find(words.slice(0, 1)) : null);
  if (!m) return null;
  const end = m.index + m[0].length;
  let s = Math.max(0, m.index - CONTEXT_CHARS);
  if (s > 0) {
    const sp = text.indexOf(" ", s);
    if (sp > -1 && sp < m.index) s = sp + 1;
  }
  let e = Math.min(text.length, end + CONTEXT_CHARS);
  if (e < text.length) {
    const sp = text.lastIndexOf(" ", e);
    if (sp > end) e = sp;
  }
  return { pre: (s > 0 ? "…" : "") + text.slice(s, m.index), match: m[0], post: text.slice(end, e) + (e < text.length ? "…" : "") };
}

/** The hit for one FTS row: an excerpt made here for EPUB sections (long rows), else FTS5's snippet(). */
function rowHit(db: Db, rowid: number, page: number, match: string, q: string, long: boolean): PageHit {
  if (long) {
    const r = db.prepare("SELECT text FROM page_text WHERE rowid = ?").get(rowid) as { text: string } | undefined;
    const ex = r ? excerpt(r.text, q) : null;
    if (ex) return { page, ...ex };
  }
  const s = db.prepare(`SELECT ${SNIPPET} AS snip FROM page_text WHERE page_text MATCH ? AND rowid = ?`).get(match, rowid) as { snip: string } | undefined;
  return toPageHit(page, s?.snip ?? "");
}

/**
 * Sections of one EPUB that may contain `q`, in book order, each with an excerpt. The reader runs its own
 * search on just these, so this must find every section the in-browser search would: the words as a phrase
 * (foliate matches the query as one string), else the single word as a prefix.
 */
export function searchSections(db: Db, bookId: string, q: string, limit = MAX_SECTION_HITS): SectionHit[] {
  const match = ftsPhrase(q) ?? ftsQuery(q);
  if (!match) return [];
  const rows = db
    .prepare(`SELECT rowid AS rid, CAST(page AS INTEGER) AS page FROM page_text WHERE page_text MATCH ? AND book_id = ? ORDER BY CAST(page AS INTEGER) LIMIT ?`)
    .all(match, bookId, Math.max(1, Math.min(limit, MAX_SECTION_HITS))) as { rid: number; page: number }[];
  const { label } = sectionLabeler(db, bookId);
  return rows.map((r) => ({ ...rowHit(db, r.rid, r.page, match, q, true), chapter: label(r.page) }));
}

export interface TextHit extends PageHit {
  book: Pick<BookDto, "id" | "title" | "author" | "coverUrl" | "spineColor">;
  /** EPUBs: the chapter the hit is in (`page` is then the section index, not a page number). */
  chapter?: string;
  /** EPUBs: where to open the book (the section's path, which foliate can go to). PDFs open at `page`. */
  at?: string;
}

/** Pages of any book that contain every word (the "In the text" section of library search); at most `perBook` per book. */
export function searchBookText(db: Db, q: string, opts: { limit?: number; perBook?: number } = {}): TextHit[] {
  const match = ftsQuery(q);
  if (!match) return [];
  const limit = Math.min(opts.limit ?? 30, 100);
  const perBook = opts.perBook ?? 3;
  // Rows first, excerpts after for just the ones shown: SQLite would otherwise work out a snippet for every
  // matching row before sorting, which is slow once whole EPUB chapters are in the index.
  const rows = db
    .prepare(
      `SELECT t.rowid AS rid, t.book_id, CAST(t.page AS INTEGER) AS page,
         b.title, b.author, b.cover_key, b.updated_at, b.spine_color, b.format
       FROM page_text t JOIN books b ON b.id = t.book_id
       WHERE page_text MATCH ? ORDER BY rank LIMIT ?`,
    )
    .all(match, limit * 6) as { rid: number; book_id: string; page: number; title: string; author: string | null; cover_key: string | null; updated_at: string; spine_color: string; format: string }[];
  const seen = new Map<string, number>();
  const labelers = new Map<string, ReturnType<typeof sectionLabeler>>();
  const out: TextHit[] = [];
  for (const r of rows) {
    const n = seen.get(r.book_id) ?? 0;
    if (n >= perBook) continue;
    seen.set(r.book_id, n + 1);
    let where: Pick<TextHit, "chapter" | "at"> = {};
    if (r.format === "epub") {
      let l = labelers.get(r.book_id);
      if (!l) labelers.set(r.book_id, (l = sectionLabeler(db, r.book_id)));
      where = { chapter: l.label(r.page), at: l.href(r.page) };
    }
    out.push({
      ...rowHit(db, r.rid, r.page, match, q, r.format === "epub"),
      ...where,
      book: {
        id: r.book_id,
        title: r.title,
        author: r.author,
        coverUrl: r.cover_key ? `/api/books/${r.book_id}/cover?v=${encodeURIComponent(r.updated_at)}` : null,
        spineColor: r.spine_color,
      },
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function registerSearchRoutes(app: FastifyInstance, db: Db) {
  // Books ranked by relevance (all of them, newest first, when q is empty), plus matching highlights and notes.
  app.get<{ Querystring: { q?: string; format?: string; status?: string } }>("/api/search", async (req) => {
    const { q = "", format, status } = req.query;
    const books = searchBooks(db, { q, format, status });
    const notes = q.trim() ? searchNotes(db, { q, limit: 30 }) : [];
    // Phrases that only appear inside a PDF's text (#70); needs two characters so typing doesn't scan the index for every letter.
    const text = q.trim().length >= 2 ? searchBookText(db, q) : [];
    return { books, notes, text };
  });

  // Search inside one PDF (#70) or EPUB (#71): the pages (EPUB: sections, in book order, each with its
  // chapter) that match, with a little text around the match. `state` says whether the book's text has
  // been extracted yet ("pending": search in the browser instead) and whether there is any ("none": a scan).
  app.get<{ Params: { id: string }; Querystring: { q?: string; limit?: string } }>("/api/books/:id/search", async (req, reply) => {
    const book = db.prepare("SELECT format FROM books WHERE id = ?").get(req.params.id) as { format: string } | undefined;
    if (!book) return reply.code(404).send({ error: "Not found" });
    const state = pageTextState(db, req.params.id);
    if (state !== "ready") return { state, hits: [] };
    const q = req.query.q ?? "";
    if (book.format === "epub") return { state, hits: searchSections(db, req.params.id, q, Number(req.query.limit) || undefined) };
    return { state, hits: searchPages(db, req.params.id, q, Number(req.query.limit) || 100) };
  });

  // Every highlight, grouped by the caller; filter by colour, book or text.
  app.get<{ Querystring: { q?: string; color?: string; book?: string } }>("/api/notes", async (req) => ({
    notes: searchNotes(db, { q: req.query.q, color: req.query.color, bookId: req.query.book }),
  }));
}
