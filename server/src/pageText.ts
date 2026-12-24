import type { Db } from "./db.js";
import type { JobStep } from "./jobs.js";

type PdfJs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
let pdfjs: Promise<PdfJs> | undefined;
const loadPdfJs = () => (pdfjs ??= import("pdfjs-dist/legacy/build/pdf.mjs"));

/** Pages are written in batches of this many, so memory stays flat on a 1,000-page book. */
const BATCH = 25;
/** More than this on one page is not prose (a table dump, a broken font): cut it. */
const MAX_PAGE_CHARS = 100_000;

/** What a search compares: the page's text, one line, collapsed spaces. */
export const tidy = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * The text of each page of a PDF, one page at a time (nothing but the current page is kept).
 * Yields `text: ""` for pages without a text layer (scans).
 */
export async function* pageTexts(data: Buffer): AsyncGenerator<{ page: number; pages: number; text: string }> {
  const { getDocument } = await loadPdfJs();
  const doc = await getDocument({
    // A copy: pdf.js transfers (detaches) the buffer it is given.
    data: new Uint8Array(data),
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
  }).promise;
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      try {
        const content = await page.getTextContent();
        const text = tidy(content.items.map((it) => ("str" in it ? it.str + (it.hasEOL ? " " : "") : "")).join(" "));
        yield { page: n, pages: doc.numPages, text: text.slice(0, MAX_PAGE_CHARS) };
      } catch {
        yield { page: n, pages: doc.numPages, text: "" }; // one broken page doesn't lose the book
      } finally {
        page.cleanup();
      }
    }
  } finally {
    await doc.loadingTask.destroy();
  }
}

/** Replaces a book's stored page text. Safe to run twice. */
export async function storePageText(db: Db, bookId: string, data: Buffer): Promise<{ pages: number; withText: number }> {
  const exists = () => !!db.prepare("SELECT 1 FROM books WHERE id = ?").get(bookId);
  db.prepare("DELETE FROM page_text WHERE book_id = ?").run(bookId);
  const insert = db.prepare("INSERT INTO page_text (book_id, page, text) VALUES (?, ?, ?)");
  let pages = 0;
  let withText = 0;
  let batch: { page: number; text: string }[] = [];
  const flush = () => {
    if (!batch.length || !exists()) return void (batch = []);
    const rows = batch;
    batch = [];
    db.transaction(() => rows.forEach((r) => insert.run(bookId, r.page, r.text)))();
  };
  for await (const p of pageTexts(data)) {
    pages = p.pages;
    if (p.text) {
      withText++;
      batch.push({ page: p.page, text: p.text });
      if (batch.length >= BATCH) flush();
    }
  }
  flush();
  if (exists()) {
    db.prepare(
      `INSERT INTO page_text_status (book_id, pages, with_text) VALUES (?, ?, ?)
       ON CONFLICT(book_id) DO UPDATE SET pages = excluded.pages, with_text = excluded.with_text, at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    ).run(bookId, pages, withText);
  }
  return { pages, withText };
}

/** Job step (#70): extract each PDF page's text into the search index. */
export const pageTextStep: JobStep = {
  name: "page-text",
  version: 1,
  appliesTo: (b) => b.format === "pdf",
  async run(ctx) {
    const { pages, withText } = await storePageText(ctx.db, ctx.book.id, await ctx.read());
    return withText ? { status: "done", note: `${withText} of ${pages} pages` } : { status: "skipped", note: "no text layer" };
  },
};
