import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export type Format = "epub" | "pdf" | "cbz" | "txt" | "md" | "mobi" | "azw3" | "fb2" | ConvertOnlyFormat;

/** Formats the reader can't open at all: imported only when a converter is set up (#15), then read as EPUB. */
export type ConvertOnlyFormat = "docx" | "odt" | "rtf" | "djvu" | "lit" | "pdb" | "chm";

export interface BookRow {
  id: string;
  title: string;
  author: string | null;
  /** 1 when Google Books answered 429 and the book should be looked up again later. */
  google_retry: number;
  format: Format;
  file_key: string;
  file_name: string;
  file_size: number;
  file_hash: string;
  /** Starts at 1; bumped when the stored file is rewritten (e.g. linearized), so its ETag changes. */
  file_version: number;
  cover_key: string | null;
  spine_color: string;
  progress: number;
  finished_at: string | null;
  added_at: string;
  updated_at: string;
  subtitle: string | null;
  series: string | null;
  series_index: number | null;
  description: string | null;
  publisher: string | null;
  published: string | null;
  page_count: number | null;
  language: string | null;
  isbn10: string | null;
  isbn13: string | null;
  /** JSON string[] */
  subjects: string;
  /** JSON TocEntry[] */
  toc: string;
  /** JSON Record<field, "file" | "openlibrary" | "googlebooks" | "user"> */
  meta_sources: string;
  /** When online sources were last asked; null means never. */
  meta_checked_at: string | null;
  /** Opening text of the book, for the AI pass. */
  text_sample: string | null;
  /** When the AI pass ran; null means never. */
  ai_checked_at: string | null;
  /** Exact reading position (CFI for ebooks, "page:N" for PDFs); null until a client reports one. */
  locator: string | null;
  /** When `progress` and `locator` were last written (the later of client and server clock, never in the future). */
  progress_updated_at: string | null;
  /** Name of the device that wrote them, e.g. "iPhone". */
  progress_device: string | null;
  /** EPUB made from the original by the converter (#15): its storage key, size and hash; null when there is none. */
  converted_key: string | null;
  converted_size: number | null;
  converted_hash: string | null;
  /** When the converted copy was made. Progress and annotations from before belong to the original. */
  converted_at: string | null;
  /** A conversion asked for and not finished ("queued", "converting"), or the last one that "failed". */
  convert_state: "queued" | "converting" | "failed" | null;
  convert_error: string | null;
  /** Where the reader was in the original when the converted copy took over (kept, not used by the reader). */
  original_locator: string | null;
  original_progress: number | null;
}

/**
 * Whether the app made the book's file: an upload is stored at `books/<id>/<name>`. A file a scan found in
 * the books folder keeps the path it was put at, which is the owner's to manage: deleting the book leaves it.
 */
export const ownsFile = (b: Pick<BookRow, "id" | "file_key">) => b.file_key.startsWith(`books/${b.id}/`);

export interface ShelfSuggestionRow {
  id: string;
  name: string;
  /** JSON string[] */
  book_ids: string;
  reason: string | null;
  status: "open" | "accepted" | "dismissed";
  created_at: string;
}

export interface ShelfRow {
  id: string;
  name: string;
  position: number;
}

/**
 * Schema migrations, applied in order. Add new ones at the end; never edit old ones.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE books (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    author      TEXT,
    format      TEXT NOT NULL,
    file_key    TEXT NOT NULL UNIQUE,
    file_name   TEXT NOT NULL,
    file_size   INTEGER NOT NULL,
    file_hash   TEXT NOT NULL UNIQUE,
    cover_key   TEXT,
    spine_color TEXT NOT NULL,
    progress    REAL NOT NULL DEFAULT 0,
    finished_at TEXT,
    added_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE TABLE shelves (
    id       TEXT PRIMARY KEY,
    name     TEXT NOT NULL,
    position INTEGER NOT NULL
  );
  CREATE TABLE shelf_books (
    shelf_id TEXT NOT NULL REFERENCES shelves(id) ON DELETE CASCADE,
    book_id  TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    PRIMARY KEY (shelf_id, book_id)
  );
  CREATE INDEX shelf_books_book ON shelf_books(book_id);
  CREATE INDEX books_title ON books(title COLLATE NOCASE);
  `,
  // Rich metadata: from the file first, then Open Library / Google Books, then manual edits.
  `
  ALTER TABLE books ADD COLUMN subtitle TEXT;
  ALTER TABLE books ADD COLUMN series TEXT;
  ALTER TABLE books ADD COLUMN series_index REAL;
  ALTER TABLE books ADD COLUMN description TEXT;
  ALTER TABLE books ADD COLUMN publisher TEXT;
  ALTER TABLE books ADD COLUMN published TEXT;
  ALTER TABLE books ADD COLUMN page_count INTEGER;
  ALTER TABLE books ADD COLUMN language TEXT;
  ALTER TABLE books ADD COLUMN isbn10 TEXT;
  ALTER TABLE books ADD COLUMN isbn13 TEXT;
  ALTER TABLE books ADD COLUMN subjects TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE books ADD COLUMN toc TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE books ADD COLUMN meta_sources TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE books ADD COLUMN meta_checked_at TEXT;
  CREATE INDEX books_isbn13 ON books(isbn13);
  `,
  // AI pass (#29) and AI shelf suggestions (#34).
  `
  ALTER TABLE books ADD COLUMN text_sample TEXT;
  ALTER TABLE books ADD COLUMN ai_checked_at TEXT;
  CREATE TABLE shelf_suggestions (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    book_ids   TEXT NOT NULL DEFAULT '[]',
    reason     TEXT,
    -- 'open' until accepted or dismissed; dismissed names are not suggested again
    status     TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  `,
  // Reading position synced across devices (#7).
  `
  ALTER TABLE books ADD COLUMN locator TEXT;
  ALTER TABLE books ADD COLUMN progress_updated_at TEXT;
  ALTER TABLE books ADD COLUMN progress_device TEXT;
  `,
  // Books whose Google Books lookup was rate limited (HTTP 429), to retry later (#49).
  `ALTER TABLE books ADD COLUMN google_retry INTEGER NOT NULL DEFAULT 0;`,
  // Login (#11): a single owner account and its sessions (only a hash of each token is stored).
  `
  CREATE TABLE users (
    id            TEXT PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE TABLE sessions (
    id           TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash   TEXT NOT NULL UNIQUE,
    user_agent   TEXT,
    created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    expires_at   TEXT NOT NULL
  );
  CREATE INDEX sessions_user ON sessions(user_id);
  `,
  // Tags (#10).
  `
  CREATE TABLE tags (
    id   TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE
  );
  CREATE TABLE book_tags (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    tag_id  TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (book_id, tag_id)
  );
  CREATE INDEX book_tags_tag ON book_tags(tag_id);
  `,
  // Library search (#12): an FTS5 index kept in step by triggers.
  searchIndexSql(),
  // Per-book background job (#69): which step has run for which book, at which step version, and
  // the version of the stored file (part of its ETag; bumped when the file is rewritten).
  `
  ALTER TABLE books ADD COLUMN file_version INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE book_jobs (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    step    TEXT NOT NULL,
    version INTEGER NOT NULL,
    result  TEXT NOT NULL,
    at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (book_id, step)
  );
  `,
  // PDF page text (#70): one FTS5 row per page, filled by the `page-text` job step, and a status row
  // per book so "not extracted yet" and "no text layer" can be told apart.
  `
  CREATE VIRTUAL TABLE page_text USING fts5(
    book_id UNINDEXED, page UNINDEXED, text,
    tokenize = 'unicode61 remove_diacritics 2'
  );
  CREATE TABLE page_text_status (
    book_id   TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
    pages     INTEGER NOT NULL,
    with_text INTEGER NOT NULL,
    at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE TRIGGER page_text_del AFTER DELETE ON books BEGIN DELETE FROM page_text WHERE book_id = OLD.id; END;
  `,
  // Printed page numbers (#76): the label of each PDF page (from the PDF's /PageLabels or detected from
  // its text), where they came from, and the owner's own correction, which processing never touches.
  `
  CREATE TABLE page_labels (
    book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    page    INTEGER NOT NULL,
    label   TEXT NOT NULL,
    PRIMARY KEY (book_id, page)
  ) WITHOUT ROWID;
  CREATE TABLE page_label_status (
    book_id  TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
    source   TEXT NOT NULL,
    pages    INTEGER NOT NULL,
    numbered INTEGER NOT NULL
  );
  CREATE TABLE page_label_override (
    book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
    first   INTEGER NOT NULL,
    roman   INTEGER NOT NULL DEFAULT 0
  );
  `,
  // Per-user display preferences synced across devices (#19): one row per setting (theme, dimByProgress...),
  // its JSON value and when it was last changed, so each setting is last-write-wins on its own.
  `
  CREATE TABLE user_prefs (
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key        TEXT NOT NULL,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, key)
  ) WITHOUT ROWID;
  `,
  // EPUB text (#71) shares the PDF page-text index: one page_text row per spine section, with "page" being
  // the section's index in foliate's book.sections. The section paths (JSON string[], by index) label the
  // hits in library search and open the book there; NULL for PDFs.
  `ALTER TABLE page_text_status ADD COLUMN sections TEXT;`,
  // Conversion fallback (#15): an EPUB made from the original by Calibre, stored next to the covers. The original
  // file and its hash stay as they are; the reader opens the converted copy when there is one.
  `
  ALTER TABLE books ADD COLUMN converted_key TEXT;
  ALTER TABLE books ADD COLUMN converted_size INTEGER;
  ALTER TABLE books ADD COLUMN converted_hash TEXT;
  ALTER TABLE books ADD COLUMN converted_at TEXT;
  ALTER TABLE books ADD COLUMN convert_state TEXT;
  ALTER TABLE books ADD COLUMN convert_error TEXT;
  ALTER TABLE books ADD COLUMN original_locator TEXT;
  ALTER TABLE books ADD COLUMN original_progress REAL;
  `,
  // Deleted books: one row per book the owner deleted, so a storage scan doesn't import it again from a file
  // that is still in the books folder (one they put there themselves, which deleting leaves alone). Matched by
  // content hash, or by path and size (the job may have rewritten the file, so its hash no longer matches).
  // Uploading the same file through the app again removes the row.
  `
  CREATE TABLE deleted_books (
    file_hash  TEXT PRIMARY KEY,
    file_key   TEXT NOT NULL,
    file_size  INTEGER NOT NULL,
    book_id    TEXT NOT NULL,
    title      TEXT NOT NULL,
    deleted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX deleted_books_key ON deleted_books(file_key);
  `,
];

/**
 * One FTS5 row per book: title, subtitle, authors, series, tags, shelf names and description.
 * Triggers rebuild a book's row whenever the book, its tags or its shelves change, so
 * no code that edits those needs to know about the index.
 */
function searchIndexSql(): string {
  const row = (where: string) => `
    INSERT INTO book_search (book_id, title, subtitle, authors, series, tags, shelves, description)
    SELECT b.id, b.title, COALESCE(b.subtitle, ''), COALESCE(b.author, ''), COALESCE(b.series, ''),
      COALESCE((SELECT group_concat(t.name, ' ') FROM book_tags bt JOIN tags t ON t.id = bt.tag_id WHERE bt.book_id = b.id), ''),
      COALESCE((SELECT group_concat(s.name, ' ') FROM shelf_books sb JOIN shelves s ON s.id = sb.shelf_id WHERE sb.book_id = b.id), ''),
      COALESCE(b.description, '')
    FROM books b WHERE ${where};`;
  const redo = (idExpr: string) => `DELETE FROM book_search WHERE book_id = ${idExpr}; ${row(`b.id = ${idExpr}`)}`;
  return `
  CREATE VIRTUAL TABLE book_search USING fts5(
    book_id UNINDEXED, title, subtitle, authors, series, tags, shelves, description,
    tokenize = 'unicode61 remove_diacritics 2'
  );
  ${row("1")}
  CREATE TRIGGER book_search_ins AFTER INSERT ON books BEGIN ${redo("NEW.id")} END;
  CREATE TRIGGER book_search_upd AFTER UPDATE OF title, subtitle, author, series, description ON books BEGIN ${redo("NEW.id")} END;
  CREATE TRIGGER book_search_del AFTER DELETE ON books BEGIN DELETE FROM book_search WHERE book_id = OLD.id; END;
  CREATE TRIGGER book_search_tag_ins AFTER INSERT ON book_tags BEGIN ${redo("NEW.book_id")} END;
  CREATE TRIGGER book_search_tag_del AFTER DELETE ON book_tags BEGIN ${redo("OLD.book_id")} END;
  CREATE TRIGGER book_search_shelf_ins AFTER INSERT ON shelf_books BEGIN ${redo("NEW.book_id")} END;
  CREATE TRIGGER book_search_shelf_del AFTER DELETE ON shelf_books BEGIN ${redo("OLD.book_id")} END;
  CREATE TRIGGER book_search_shelf_name AFTER UPDATE OF name ON shelves BEGIN
    DELETE FROM book_search WHERE book_id IN (SELECT book_id FROM shelf_books WHERE shelf_id = NEW.id);
    ${row("b.id IN (SELECT book_id FROM shelf_books WHERE shelf_id = NEW.id)")}
  END;
  `;
}

export function openDb(file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  const version = db.pragma("user_version", { simple: true }) as number;
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
  return db;
}

export type Db = ReturnType<typeof openDb>;
