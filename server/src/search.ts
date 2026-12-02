import type { FastifyInstance } from "fastify";
import { COLORS, toAnnotation, type Annotation, type Row } from "./annotations.js";
import type { BookRow, Db } from "./db.js";
import { toDto, type BookDto } from "./library.js";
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
  book: Pick<BookDto, "id" | "title" | "author" | "coverUrl" | "spineColor">;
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
  const where = ["a.kind = 'highlight'"];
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
            `SELECT a.*, b.title AS b_title, b.author AS b_author, b.cover_key, b.updated_at AS b_updated, b.spine_color
             FROM annotation_search s JOIN annotations a ON a.id = s.annotation_id JOIN books b ON b.id = a.book_id
             WHERE annotation_search MATCH ? AND ${where.join(" AND ")} ORDER BY bm25(annotation_search, 0, 0, 1, 2) LIMIT ?`,
          )
          .all(match, ...params, limit)
      : db
          .prepare(
            `SELECT a.*, b.title AS b_title, b.author AS b_author, b.cover_key, b.updated_at AS b_updated, b.spine_color
             FROM annotations a JOIN books b ON b.id = a.book_id
             WHERE ${where.join(" AND ")} ORDER BY b.title COLLATE NOCASE, a.fraction, a.created_at LIMIT ?`,
          )
          .all(...params, limit)
  ) as (Row & { b_title: string; b_author: string | null; cover_key: string | null; b_updated: string; spine_color: string })[];
  return rows.map((r) => ({
    annotation: toAnnotation(r),
    book: {
      id: r.book_id,
      title: r.b_title,
      author: r.b_author,
      coverUrl: r.cover_key ? `/api/books/${r.book_id}/cover?v=${encodeURIComponent(r.b_updated)}` : null,
      spineColor: r.spine_color,
    },
  }));
}

export function registerSearchRoutes(app: FastifyInstance, db: Db) {
  // Books ranked by relevance (all of them, newest first, when q is empty), plus matching highlights and notes.
  app.get<{ Querystring: { q?: string; format?: string; status?: string } }>("/api/search", async (req) => {
    const { q = "", format, status } = req.query;
    const books = searchBooks(db, { q, format, status });
    const notes = q.trim() ? searchNotes(db, { q, limit: 30 }) : [];
    return { books, notes };
  });

  // Every highlight, grouped by the caller; filter by colour, book or text.
  app.get<{ Querystring: { q?: string; color?: string; book?: string } }>("/api/notes", async (req) => ({
    notes: searchNotes(db, { q: req.query.q, color: req.query.color, bookId: req.query.book }),
  }));
}
