import type { Annotation, Row } from "./annotations.js";
import { toAnnotation } from "./annotations.js";
import type { BookRow, Db } from "./db.js";
import type { TocEntry } from "./formats/index.js";
import { HttpError } from "./library.js";
import { effectiveLabels } from "./pageLabels.js";
import { sectionChapter } from "./sectionText.js";
import { tagsOfBook } from "./tags.js";

/**
 * Exporting highlights, notes and bookmarks (#17), as Markdown for Obsidian and similar tools (one file per
 * book, YAML frontmatter) and as JSON complete enough to import again. Deleted annotations (tombstones) are
 * never exported.
 *
 * Where each note is, best first:
 * - chapter: the label the reader stored with it (the TOC entry it was made in); else, for an EPUB, the TOC
 *   entry of its spine section (from the CFI and the section list of the text index, #71); for a PDF, the last
 *   outline entry at or before its page.
 * - page (PDF): the printed page label (#76) when the book has them, else the page's place in the file.
 * - link: `<base>/#read=<book>&at=<CFI or page>`, which opens the reader there (as the notes list does).
 */

export interface ExportBook {
  id: string;
  title: string;
  author: string | null;
  authors: string[];
  subtitle: string | null;
  series: string | null;
  seriesIndex: number | null;
  format: string;
  tags: string[];
  isbn10: string | null;
  isbn13: string | null;
  /** To find the same book in another library when importing (the hash of the file as uploaded). */
  fileHash: string;
  fileName: string;
  addedAt: string;
  /** Opens the book's details in the app; null without a base URL. */
  link: string | null;
}

export interface ExportNote {
  id: string;
  kind: Annotation["kind"];
  locator: string;
  page: number | null;
  /** The printed page number (PDF, #76); null when the book has none for that page. */
  pageLabel: string | null;
  rects: Annotation["rects"];
  text: string | null;
  note: string | null;
  color: Annotation["color"];
  /** The label the reader stored with the note. */
  label: string | null;
  /** The chapter, from `label` or worked out from the book's contents. */
  chapter: string | null;
  fraction: number;
  createdAt: string;
  updatedAt: string;
  /** Opens the reader at the note; null without a base URL. */
  link: string | null;
}

export interface BookNotes {
  book: ExportBook;
  notes: ExportNote[];
}

/** The authors in the stored author line ("A, B" as the metadata code joins them; "Surname, Given" kept whole). */
export function splitAuthors(author: string | null): string[] {
  if (!author?.trim()) return [];
  const parts = author.split(/\s*(?:;|&|,)\s*|\s+and\s+/).map((s) => s.trim()).filter(Boolean);
  // "Tolkien, J. R. R." is one author written surname first.
  if (parts.length === 2 && author.includes(",") && !/\s/.test(parts[0]!) && /^(?:\p{Lu}\.\s*)+$|^\p{L}+$/u.test(parts[1]!)) return [author.trim()];
  return [...new Set(parts)];
}

/** The spine index foliate's CFIs start with: `epubcfi(/6/<2(n+1)>…`. */
export function cfiSpineIndex(locator: string): number | null {
  const m = /^epubcfi\(\/6\/(\d+)/.exec(locator);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 2 && n % 2 === 0 ? n / 2 - 1 : null;
}

/** `#read=<book>&at=<where>` on `base`: the reader's own deep link (see App.tsx). */
export function readerLink(base: string | null, bookId: string, locator: string): string | null {
  if (!base) return null;
  const at = locator.startsWith("page:") ? locator.slice(5) : locator;
  return `${base}/#${new URLSearchParams({ read: bookId, at })}`;
}

const bookLink = (base: string | null, bookId: string) => (base ? `${base}/#${new URLSearchParams({ book: bookId })}` : null);

interface Context {
  toc: TocEntry[];
  sections: (string | null)[] | null;
  labels: string[] | null;
}

function chapterOf(a: Annotation, book: BookRow, ctx: Context): string | null {
  const stored = a.label?.trim();
  if (stored) return stored;
  if (a.page != null && ctx.toc.length) return [...ctx.toc].reverse().find((t) => t.page != null && t.page <= a.page!)?.title ?? null;
  if (book.format === "epub" && ctx.sections) {
    const i = cfiSpineIndex(a.locator);
    if (i != null && i < ctx.sections.length) return sectionChapter(ctx.toc, ctx.sections, i);
  }
  return null;
}

function contextOf(db: Db, book: BookRow): Context {
  let toc: TocEntry[] = [];
  try {
    toc = JSON.parse(book.toc || "[]") as TocEntry[];
  } catch {
    // An unreadable TOC only means no chapter names.
  }
  let sections: (string | null)[] | null = null;
  if (book.format === "epub") {
    const row = db.prepare("SELECT sections FROM page_text_status WHERE book_id = ?").get(book.id) as { sections: string | null } | undefined;
    try {
      sections = row?.sections ? (JSON.parse(row.sections) as (string | null)[]) : null;
    } catch {
      sections = null;
    }
  }
  const labels = book.format === "pdf" ? (effectiveLabels(db, book.id)?.labels ?? null) : null;
  return { toc, sections, labels };
}

function exportBook(db: Db, b: BookRow, base: string | null): ExportBook {
  return {
    id: b.id,
    title: b.title,
    author: b.author,
    authors: splitAuthors(b.author),
    subtitle: b.subtitle,
    series: b.series,
    seriesIndex: b.series_index,
    format: b.format,
    tags: tagsOfBook(db, b.id),
    isbn10: b.isbn10,
    isbn13: b.isbn13,
    fileHash: b.file_hash,
    fileName: b.file_name,
    addedAt: b.added_at,
    link: bookLink(base, b.id),
  };
}

/**
 * The notes to export: one book's (with `bookId`, even when it has none; 404 for an unknown book), or every
 * book that has at least one, by title.
 */
export function collectNotes(db: Db, opts: { bookId?: string; base: string | null }): BookNotes[] {
  const books = opts.bookId
    ? (db.prepare("SELECT * FROM books WHERE id = ?").all(opts.bookId) as BookRow[])
    : (db
        .prepare(
          `SELECT * FROM books b WHERE EXISTS (SELECT 1 FROM annotations a WHERE a.book_id = b.id AND a.deleted_at IS NULL)
           ORDER BY b.title COLLATE NOCASE, b.added_at, b.id`,
        )
        .all() as BookRow[]);
  if (opts.bookId && !books.length) throw new HttpError(404, "Book not found");
  const list = db.prepare("SELECT * FROM annotations WHERE book_id = ? AND deleted_at IS NULL ORDER BY fraction, created_at, id");
  return books.map((b) => {
    const ctx = contextOf(db, b);
    const notes = (list.all(b.id) as Row[]).map(toAnnotation).map(
      (a): ExportNote => ({
        id: a.id,
        kind: a.kind,
        locator: a.locator,
        page: a.page,
        pageLabel: a.page != null ? ctx.labels?.[a.page - 1] || null : null,
        rects: a.rects,
        text: a.text,
        note: a.note,
        color: a.color,
        label: a.label,
        chapter: chapterOf(a, b, ctx),
        fraction: a.fraction,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
        link: readerLink(opts.base, b.id, a.locator),
      }),
    );
    return { book: exportBook(db, b, opts.base), notes };
  });
}

// ---------- JSON ----------

export const JSON_FORMAT = "library-notes";
export const JSON_VERSION = 1;

/** Everything needed to import the notes again: the book's identity and each annotation as stored. */
export function toJson(books: BookNotes[], exportedAt: string) {
  return { format: JSON_FORMAT, version: JSON_VERSION, exportedAt, books };
}

// ---------- Markdown ----------

const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** A YAML double-quoted scalar: JSON's escaping, plus the characters YAML treats as line breaks or BOM. */
export function yamlString(s: string): string {
  return JSON.stringify(s.replace(lone, "\ufffd")).replace(/[\u0085\u2028\u2029\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * Text from the book as literal Markdown: characters that Markdown or Obsidian would read as formatting,
 * links, tags, embeds, HTML or math are backslash-escaped, as are list, heading and quote markers at the start
 * of a line.
 */
export function escapeMarkdown(s: string): string {
  return s
    .replace(/[\\`*_[\]<>|~=$%#&^]/g, "\\$&")
    .replace(/^(\s*)([-+])(?=\s|$)/gm, "$1\\$2")
    .replace(/^(\s*\d+)([.)])(?=\s|$)/gm, "$1\\$2");
}

/** One line of text: line breaks and runs of spaces become one space. */
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** An Obsidian tag: letters, numbers, `_`, `-` and `/`, spaces as `-`, and not only digits. */
export function obsidianTag(name: string): string | null {
  const t = oneLine(name).replace(/ /g, "-").replace(/[^\p{L}\p{N}_\-/]/gu, "");
  return t && !/^[\d/_-]+$/.test(t) ? t : null;
}

const COLOR_NAMES: Record<string, string> = { yellow: "Yellow", green: "Green", blue: "Blue", pink: "Pink", purple: "Purple" };

/** Where the note is, for the line under it: the printed page for a PDF, else how far into the book. */
export function placeOf(n: ExportNote): string {
  if (n.page != null) return `p. ${n.pageLabel ?? n.page}`;
  return `${Math.round(n.fraction * 100)}%`;
}

const quote = (text: string) =>
  escapeMarkdown(text.replace(/\r\n?/g, "\n").trim())
    .split("\n")
    .map((l) => (l.trim() ? `> ${l.trimEnd()}` : ">"))
    .join("\n");

/** Line endings normalised and surrounding blank lines dropped; the note itself is the reader's own Markdown. */
const noteText = (note: string) => note.replace(/\r\n?/g, "\n").replace(/^\s*\n|\s+$/g, "");

/** The latest change to a book's notes, or null when it has none. */
export const lastChange = (b: BookNotes) => b.notes.reduce<string | null>((m, n) => (m === null || n.updatedAt > m ? n.updatedAt : m), null);

/**
 * One book's notes as Markdown: frontmatter (title, authors, format, tags, export date, ids), then the
 * highlights by chapter, each with its quote, its note and a line with colour, place and a link back, then the
 * bookmarks.
 */
export function toMarkdown(b: BookNotes, exportedAt: string): string {
  const { book } = b;
  const highlights = b.notes.filter((n) => n.kind === "highlight");
  const bookmarks = b.notes.filter((n) => n.kind === "bookmark");
  const fm: string[] = ["---", `title: ${yamlString(book.title)}`];
  if (book.author) fm.push(`author: ${yamlString(book.author)}`);
  if (book.authors.length) fm.push("authors:", ...book.authors.map((a) => `  - ${yamlString(a)}`));
  if (book.series) fm.push(`series: ${yamlString(book.series)}`);
  if (book.isbn13 || book.isbn10) fm.push(`isbn: ${yamlString((book.isbn13 || book.isbn10)!)}`);
  fm.push(`format: ${yamlString(book.format)}`);
  const tags = [...new Set(book.tags.map(obsidianTag).filter((t): t is string => !!t))];
  fm.push(tags.length ? "tags:" : "tags: []", ...tags.map((t) => `  - ${yamlString(t)}`));
  fm.push(`highlights: ${highlights.length}`, `bookmarks: ${bookmarks.length}`);
  const updated = lastChange(b);
  if (updated) fm.push(`updated: ${yamlString(updated)}`);
  fm.push(`exported: ${yamlString(exportedAt)}`, `library_id: ${yamlString(book.id)}`);
  if (book.link) fm.push(`library_link: ${yamlString(book.link)}`);
  fm.push("---");

  const out: string[] = [fm.join("\n"), `# ${escapeMarkdown(oneLine(book.title)) || "Untitled"}`];
  if (book.author) out.push(`*by ${escapeMarkdown(oneLine(book.author))}*`);
  if (!highlights.length && !bookmarks.length) out.push("*No highlights or bookmarks yet.*");

  if (highlights.length) {
    out.push("## Highlights");
    const anyChapter = highlights.some((n) => n.chapter);
    let current: string | null | undefined;
    for (const n of highlights) {
      const chapter = n.chapter ? oneLine(n.chapter) : null;
      if (anyChapter && chapter !== current) out.push(`### ${chapter ? escapeMarkdown(chapter) : "Other highlights"}`);
      current = chapter;
      if (n.text?.trim()) out.push(quote(n.text));
      if (n.note && noteText(n.note)) out.push(noteText(n.note));
      const meta = [COLOR_NAMES[n.color ?? "yellow"] ?? "Yellow", placeOf(n)];
      out.push(`*${meta.join(" · ")}*${n.link ? ` · [Open in Library](${n.link})` : ""}`);
    }
  }

  if (bookmarks.length) {
    out.push("## Bookmarks");
    out.push(
      bookmarks
        .map((n) => {
          const where = [n.chapter ? escapeMarkdown(oneLine(n.chapter)) : null, placeOf(n)].filter(Boolean).join(" · ");
          return `- ${where}${n.link ? ` · [Open in Library](${n.link})` : ""}`;
        })
        .join("\n"),
    );
  }
  return `${out.join("\n\n")}\n`;
}

// ---------- file names ----------

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;
const MAX_NAME_BYTES = 120;

/** Cuts a string to at most `max` UTF-8 bytes without splitting a character. */
function clipBytes(s: string, max: number): string {
  let out = "";
  let bytes = 0;
  for (const ch of s) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > max) break;
    out += ch;
    bytes += n;
  }
  return out;
}

/**
 * A file name (without extension) that is safe on Linux, macOS, Windows and SMB shares and in Obsidian links:
 * no path separators, control characters, `\ / : * ? " < > |`, or Obsidian's `# ^ [ ] |`; no leading dot,
 * no trailing dot or space, not a reserved Windows name, at most 120 bytes.
 */
export function safeFileName(title: string): string {
  let s = title
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/[\\/:*?"<>|#^[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+/, "");
  s = clipBytes(s, MAX_NAME_BYTES).replace(/[.\s]+$/, "");
  if (!s) s = "Untitled";
  if (RESERVED.test(s)) s = `_${s}`;
  return s;
}

/**
 * Unique `<title>.md` names for these books. Books are taken oldest first, so a book keeps its name when
 * another with the same title arrives; the later one gets its id's start added. Names are compared without
 * case (macOS, Windows and most NAS shares ignore it). `taken` holds names (lower case) that must not be used.
 */
export function uniqueFileNames(books: { id: string; title: string; addedAt?: string }[], taken: Set<string> = new Set()): Map<string, string> {
  const used = new Set(taken);
  const out = new Map<string, string>();
  const order = [...books].sort((a, b) => (a.addedAt ?? "").localeCompare(b.addedAt ?? "") || a.id.localeCompare(b.id));
  for (const b of order) {
    const base = safeFileName(b.title);
    let name = `${base}.md`;
    if (used.has(name.toLowerCase())) name = `${clipBytes(base, MAX_NAME_BYTES - 11).trimEnd()} (${b.id.replace(/[^\w-]/g, "").slice(0, 8)}).md`;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base} (${i}).md`;
    used.add(name.toLowerCase());
    out.set(b.id, name);
  }
  return out;
}

/** `Content-Disposition` for a download, with a plain ASCII fallback name and the real one in UTF-8. */
export function attachment(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}
