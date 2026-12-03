import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Db } from "./db.js";
import { HttpError } from "./library.js";

/**
 * Highlights, notes and bookmarks (#48).
 *
 * Kept in their own module and table so the reader tools stay separate from the
 * library and metadata code. The table is created idempotently on start-up.
 *
 * Where an annotation points:
 * - EPUB, MOBI/AZW3, FB2, CBZ: `locator` is a CFI from foliate-js.
 * - PDF: `locator` is "page:<n>" and `rects` holds highlight boxes as fractions of the page (0–1),
 *   so they line up at any zoom or screen size.
 */
export type AnnotationKind = "highlight" | "bookmark";

export const COLORS = ["yellow", "green", "blue", "pink", "purple"] as const;
export type AnnotationColor = (typeof COLORS)[number];

export interface Annotation {
  id: string;
  bookId: string;
  kind: AnnotationKind;
  locator: string;
  page: number | null;
  rects: [number, number, number, number][];
  text: string | null;
  note: string | null;
  color: AnnotationColor | null;
  label: string | null;
  /** Position in the book, 0–1, for sorting. */
  fraction: number;
  createdAt: string;
  /** When the item was last edited, by the clock of the device that did it (capped at the server's). Decides which of two edits wins. */
  updatedAt: string;
  /** When the server stored the latest change. Devices pull "everything since" by this, so a change made offline and sent late is still seen. */
  changedAt: string;
  /** Set when the item was deleted; the row stays as a tombstone so other devices learn of it. */
  deletedAt: string | null;
}

export interface Row {
  id: string;
  book_id: string;
  kind: AnnotationKind;
  locator: string;
  page: number | null;
  rects: string;
  text: string | null;
  note: string | null;
  color: AnnotationColor | null;
  label: string | null;
  fraction: number;
  created_at: string;
  updated_at: string;
  changed_at: string | null;
  deleted_at: string | null;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS annotations (
    id         TEXT PRIMARY KEY,
    book_id    TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,
    locator    TEXT NOT NULL,
    page       INTEGER,
    rects      TEXT NOT NULL DEFAULT '[]',
    text       TEXT,
    note       TEXT,
    color      TEXT,
    label      TEXT,
    fraction   REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX IF NOT EXISTS annotations_book ON annotations(book_id, fraction);
`;

export const toAnnotation = (r: Row): Annotation => ({
  id: r.id,
  bookId: r.book_id,
  kind: r.kind,
  locator: r.locator,
  page: r.page,
  rects: JSON.parse(r.rects) as Annotation["rects"],
  text: r.text,
  note: r.note,
  color: r.color,
  label: r.label,
  fraction: r.fraction,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  changedAt: r.changed_at ?? r.updated_at,
  deletedAt: r.deleted_at,
});

const nowIso = () => new Date().toISOString();
/** A client's own time for a change, never later than the server's clock (so a fast clock can't win forever). */
const clientTime = (v: unknown): string => {
  const ms = typeof v === "string" ? Date.parse(v) : NaN;
  return new Date(Number.isFinite(ms) ? Math.min(ms, Date.now()) : Date.now()).toISOString();
};
const VALID_ID = /^[\w-]{8,64}$/;

const MAX_TEXT = 4000;
const MAX_NOTE = 20000;
const clip = (s: unknown, n: number) => (typeof s === "string" ? s.slice(0, n) : null);
const isColor = (c: unknown): c is AnnotationColor => COLORS.includes(c as AnnotationColor);

function cleanRects(v: unknown): Annotation["rects"] {
  if (!Array.isArray(v)) return [];
  return v
    .slice(0, 200)
    .filter((r): r is number[] => Array.isArray(r) && r.length === 4 && r.every((n) => typeof n === "number" && Number.isFinite(n)))
    .map((r) => r.map((n) => Math.round(Math.min(1, Math.max(0, n)) * 1e5) / 1e5) as Annotation["rects"][number]);
}

/** Search over quoted text and notes (#12), kept in step by triggers. Backfilled the first time it is created. */
const SEARCH_SCHEMA = `
  CREATE VIRTUAL TABLE annotation_search USING fts5(
    annotation_id UNINDEXED, book_id UNINDEXED, text, note, tokenize = 'unicode61 remove_diacritics 2'
  );
  INSERT INTO annotation_search (annotation_id, book_id, text, note)
    SELECT id, book_id, COALESCE(text, ''), COALESCE(note, '') FROM annotations WHERE kind = 'highlight';
  CREATE TRIGGER annotation_search_ins AFTER INSERT ON annotations WHEN NEW.kind = 'highlight' BEGIN
    INSERT INTO annotation_search (annotation_id, book_id, text, note) VALUES (NEW.id, NEW.book_id, COALESCE(NEW.text, ''), COALESCE(NEW.note, ''));
  END;
  CREATE TRIGGER annotation_search_upd AFTER UPDATE OF text, note ON annotations WHEN NEW.kind = 'highlight' BEGIN
    DELETE FROM annotation_search WHERE annotation_id = OLD.id;
    INSERT INTO annotation_search (annotation_id, book_id, text, note) VALUES (NEW.id, NEW.book_id, COALESCE(NEW.text, ''), COALESCE(NEW.note, ''));
  END;
  CREATE TRIGGER annotation_search_del AFTER DELETE ON annotations BEGIN
    DELETE FROM annotation_search WHERE annotation_id = OLD.id;
  END;
`;

export class Annotations {
  constructor(private db: Db) {
    db.exec(SCHEMA);
    // Offline sync (#13). Additive only: new nullable columns and an index, so an older server version still runs on this file.
    const cols = (db.prepare("PRAGMA table_info(annotations)").all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes("deleted_at")) db.exec("ALTER TABLE annotations ADD COLUMN deleted_at TEXT");
    if (!cols.includes("changed_at")) {
      db.exec("ALTER TABLE annotations ADD COLUMN changed_at TEXT");
      db.exec("UPDATE annotations SET changed_at = updated_at");
    }
    db.exec("CREATE INDEX IF NOT EXISTS annotations_changed ON annotations(book_id, changed_at)");
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'annotation_search'").get()) db.exec(SEARCH_SCHEMA);
    // A deleted highlight leaves the text search (the row itself stays as a tombstone).
    db.exec(`CREATE TRIGGER IF NOT EXISTS annotation_search_soft AFTER UPDATE OF deleted_at ON annotations WHEN NEW.deleted_at IS NOT NULL BEGIN
      DELETE FROM annotation_search WHERE annotation_id = OLD.id;
    END`);
  }

  /**
   * A book's annotations. With `since`, instead everything stored at or after that time (see `changedAt`),
   * deletions included, so a device can catch up without downloading the whole list.
   */
  list(bookId: string, since?: string): Annotation[] {
    this.requireBook(bookId);
    if (since !== undefined && !Number.isFinite(Date.parse(since))) throw new HttpError(400, "since must be a date");
    const rows =
      since === undefined
        ? this.db.prepare(`SELECT * FROM annotations WHERE book_id = ? AND deleted_at IS NULL ORDER BY fraction, created_at`).all(bookId)
        : this.db.prepare(`SELECT * FROM annotations WHERE book_id = ? AND changed_at >= ? ORDER BY fraction, created_at`).all(bookId, new Date(Date.parse(since)).toISOString());
    return (rows as Row[]).map(toAnnotation);
  }

  create(bookId: string, body: Record<string, unknown>): Annotation {
    this.requireBook(bookId);
    const kind = body.kind;
    if (kind !== "highlight" && kind !== "bookmark") throw new HttpError(400, "kind must be highlight or bookmark");
    const locator = clip(body.locator, 2000);
    if (!locator) throw new HttpError(400, "locator is required");
    const color = kind === "highlight" ? (isColor(body.color) ? body.color : "yellow") : null;
    // A device may choose the id (an item made offline needs one before the server has seen it); sending
    // the same item twice is then harmless.
    const wanted = typeof body.id === "string" && VALID_ID.test(body.id) ? body.id : null;
    const id = wanted ?? randomUUID();
    if (wanted) {
      const existing = this.db.prepare(`SELECT * FROM annotations WHERE id = ?`).get(wanted) as Row | undefined;
      if (existing) {
        if (existing.book_id !== bookId) throw new HttpError(409, "That id belongs to another book");
        return toAnnotation(existing);
      }
    }
    const at = clientTime(body.at);
    this.db
      .prepare(
        `INSERT INTO annotations (id, book_id, kind, locator, page, rects, text, note, color, label, fraction, created_at, updated_at, changed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        bookId,
        kind,
        locator,
        typeof body.page === "number" ? Math.round(body.page) : null,
        JSON.stringify(cleanRects(body.rects)),
        clip(body.text, MAX_TEXT),
        clip(body.note, MAX_NOTE) || null,
        color,
        clip(body.label, 300),
        typeof body.fraction === "number" ? Math.min(1, Math.max(0, body.fraction)) : 0,
        at,
        at,
        nowIso(),
      );
    return this.get(id);
  }

  /**
   * Edits a highlight's colour or note. `at` is when the device made the edit: an edit older than what is
   * stored is ignored (the newer one wins) and the stored version is returned.
   */
  update(id: string, body: Record<string, unknown>): Annotation {
    const a = this.get(id);
    if (a.deletedAt) throw new HttpError(404, "Annotation not found");
    const at = clientTime(body.at);
    if (at < a.updatedAt) return a;
    const color = body.color === undefined ? a.color : isColor(body.color) && a.kind === "highlight" ? body.color : a.color;
    const note = body.note === undefined ? a.note : clip(body.note, MAX_NOTE) || null;
    this.db
      .prepare(`UPDATE annotations SET color = ?, note = ?, updated_at = ?, changed_at = ? WHERE id = ?`)
      .run(color, note, at, nowIso(), id);
    return this.get(id);
  }

  /** Deletes for good from the reader's point of view, but keeps a tombstone so other devices drop it too. A delete wins over any edit. */
  remove(id: string, at?: unknown) {
    const a = this.get(id);
    if (a.deletedAt) return;
    const when = clientTime(at);
    this.db
      .prepare(`UPDATE annotations SET deleted_at = ?, updated_at = MAX(updated_at, ?), changed_at = ? WHERE id = ?`)
      .run(when, when, nowIso(), id);
  }

  get(id: string): Annotation {
    const row = this.db.prepare(`SELECT * FROM annotations WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new HttpError(404, "Annotation not found");
    return toAnnotation(row);
  }

  private requireBook(bookId: string) {
    if (!this.db.prepare(`SELECT 1 FROM books WHERE id = ?`).get(bookId)) throw new HttpError(404, "Book not found");
  }
}

export function registerAnnotationRoutes(app: FastifyInstance, db: Db) {
  const notes = new Annotations(db);
  type P = { Params: { id: string } };
  app.get<P & { Querystring: { since?: string } }>("/api/books/:id/annotations", async (req) => notes.list(req.params.id, req.query.since));
  app.post<P & { Body: Record<string, unknown> }>("/api/books/:id/annotations", async (req, reply) =>
    reply.status(201).send(notes.create(req.params.id, req.body ?? {})),
  );
  app.patch<P & { Body: Record<string, unknown> }>("/api/annotations/:id", async (req) => notes.update(req.params.id, req.body ?? {}));
  app.delete<P & { Querystring: { at?: string } }>("/api/annotations/:id", async (req, reply) => {
    notes.remove(req.params.id, req.query.at);
    return reply.status(204).send();
  });
  return notes;
}
