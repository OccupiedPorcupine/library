import type { FastifyInstance } from "fastify";
import type { Db } from "./db.js";
import type { JobStep } from "./jobs.js";

/**
 * Printed page numbers for PDFs (#76). Locators stay physical (`page:N`, the Nth page of the file);
 * a label is only what the reader shows and accepts. Where labels come from, best first:
 * the owner's correction, the PDF's own /PageLabels, detection from the page text.
 */

export type LabelSource = "manual" | "pdf" | "detected" | "none";

// ---------- roman numerals ----------

const ROMAN = /^(?=[ivxlcdm]+$)m{0,3}(cm|cd|d?c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/i;
const VALUES: [string, number][] = [["m", 1000], ["cm", 900], ["d", 500], ["cd", 400], ["c", 100], ["xc", 90], ["l", 50], ["xl", 40], ["x", 10], ["ix", 9], ["v", 5], ["iv", 4], ["i", 1]];

export function toRoman(n: number): string {
  let out = "";
  for (const [s, v] of VALUES) while (n >= v) ((out += s), (n -= v));
  return out;
}

/** The value of a roman numeral (either case), or null when it isn't a well-formed one. */
export function fromRoman(s: string): number | null {
  if (!ROMAN.test(s)) return null;
  const t = s.toLowerCase();
  let n = 0;
  for (let i = 0; i < t.length; i++) {
    const v = VALUES.find(([k]) => k === t[i])![1];
    const next = VALUES.find(([k]) => k === t[i + 1])?.[1] ?? 0;
    n += v < next ? -v : v;
  }
  return n;
}

// ---------- detection from page text ----------

const edge = (t: string) => t.replace(/^[\s\-–—.,|·•[\]()]+|[\s\-–—.,|·•[\]()]+$/g, "");

/** Numbers that could be a printed page number: a lone number or numeral at the start or end of the page's text. */
function candidates(text: string): { arabic: number[]; roman: number[] } {
  const words = text.split(" ").filter(Boolean);
  const out = { arabic: new Set<number>(), roman: new Set<number>() };
  for (const w of [words[0], words[words.length - 1]]) {
    const t = w ? edge(w) : "";
    if (!t) continue;
    if (/^\d{1,4}$/.test(t)) {
      const n = Number(t);
      if (n >= 1) out.arabic.add(n);
    } else if (t.length <= 8) {
      // Only a numeral written in one case ("xii", "XII"), and not a word that happens to be one ("mix").
      const v = t === t.toLowerCase() || t === t.toUpperCase() ? fromRoman(t) : null;
      if (v && v <= 60 && (t.length > 1 || "ivx".includes(t.toLowerCase()))) out.roman.add(v);
    }
  }
  return { arabic: [...out.arabic], roman: [...out.roman] };
}

interface Run {
  offset: number;
  votes: number;
  first: number;
  last: number;
}

/** Offsets (physical page − printed number) that at least `min` pages agree on, with where those pages are. */
function runs(votes: Map<number, number[]>, min: number): Run[] {
  const out: Run[] = [];
  for (const [offset, pages] of votes) if (pages.length >= min) out.push({ offset, votes: pages.length, first: Math.min(...pages), last: Math.max(...pages) });
  return out.sort((a, b) => a.first - b.first);
}

/**
 * Works out the printed numbers from the text of each page (index 0 = page 1; "" for a page without text).
 *
 * - Arabic numbers at the top or bottom vote for an offset (physical page − printed number). The offset most pages
 *   agree on must hold for a clear majority of the pages that have a candidate; a few more offsets that enough pages
 *   agree on are runs after unnumbered inserts (plates), and the pages between runs stay unnumbered.
 * - Roman numerals before the first arabic run are front matter; pages before them (cover, title page) stay unnumbered.
 * Returns null when there is no trustworthy numbering (a scan without text, or numbers that don't line up).
 */
export function detectLabels(texts: string[]): (string | null)[] | null {
  const n = texts.length;
  const arabicVotes = new Map<number, number[]>();
  const romanVotes = new Map<number, number[]>();
  let withArabic = 0;
  texts.forEach((t, i) => {
    const page = i + 1;
    const c = candidates(t);
    if (c.arabic.length) withArabic++;
    for (const num of c.arabic) if (page - num >= 0) arabicVotes.set(page - num, [...(arabicVotes.get(page - num) ?? []), page]);
    for (const num of c.roman) if (page - num >= 0) romanVotes.set(page - num, [...(romanVotes.get(page - num) ?? []), page]);
  });
  if (!withArabic) return null;
  // Runs of agreement, in page order; where two overlap the better supported one wins.
  let found = runs(arabicVotes, 3);
  const kept: Run[] = [];
  for (const r of found.sort((a, b) => b.votes - a.votes)) if (!kept.some((k) => r.first <= k.last && k.first <= r.last)) kept.push(r);
  found = kept.sort((a, b) => a.first - b.first);
  // The runs together must explain a clear majority of the pages that have a candidate number.
  if (!found.length || found.reduce((n, r) => n + r.votes, 0) < withArabic * 0.5) return null;

  const labels: (string | null)[] = Array(n).fill(null);
  found.forEach((r, k) => {
    // The first run reaches back to printed page 1, the last forward to the end of the book.
    const start = k === 0 ? Math.max(1, r.offset + 1) : r.first;
    const end = k === found.length - 1 ? n : r.last;
    for (let p = start; p <= end; p++) if (p - r.offset >= 1) labels[p - 1] = String(p - r.offset);
  });

  // Front matter: roman numerals before the arabic numbering starts.
  const firstArabic = labels.findIndex((l) => l !== null) + 1;
  const rom = runs(
    new Map([...romanVotes].map(([o, pages]) => [o, pages.filter((p) => p < firstArabic)])),
    2,
  ).sort((a, b) => b.votes - a.votes)[0];
  if (rom) for (let p = rom.offset + 1; p < firstArabic; p++) if (p >= 1) labels[p - 1] = toRoman(p - rom.offset);
  return labels;
}

// ---------- the PDF's own labels ----------

/**
 * pdf.js's /PageLabels as labels per page ("" where a page has none), or null when the table is missing, empty
 * or just the physical numbers (it says nothing), or doesn't look sane.
 */
export function usePdfLabels(labels: string[] | null | undefined, pages: number): (string | null)[] | null {
  if (!labels || labels.length !== pages || !pages) return null;
  const clean = labels.map((l) => (l ?? "").trim());
  if (clean.every((l, i) => l === String(i + 1) || l === "")) return null;
  // The main run of arabic numbers must be (mostly) unique and counting up.
  const arabic = clean.map((l, i) => ({ l, i })).filter((x) => /^\d+$/.test(x.l));
  if (arabic.length > 3) {
    const dups = arabic.length - new Set(arabic.map((x) => x.l)).size;
    if (dups > arabic.length * 0.05) return null;
    let up = 0;
    for (let k = 1; k < arabic.length; k++) if (Number(arabic[k]!.l) === Number(arabic[k - 1]!.l) + 1) up++;
    if (up < (arabic.length - 1) * 0.8) return null;
  }
  return clean.map((l) => l || null);
}

// ---------- the owner's correction ----------

/** "Printed page 1 is PDF page `first`", with the pages before it numbered i, ii, iii… when `roman`. */
export function overrideLabels(pages: number, first: number, roman: boolean): (string | null)[] {
  return Array.from({ length: pages }, (_, i) => {
    const p = i + 1;
    if (p >= first) return String(p - first + 1);
    return roman ? toRoman(p) : null;
  });
}

// ---------- storage ----------

export interface LabelSummary {
  source: LabelSource;
  pages: number;
  numbered: number;
  /** The owner's own setting, to show it again in the form. */
  override: { first: number; roman: boolean } | null;
}

interface StatusRow {
  source: Exclude<LabelSource, "manual">;
  pages: number;
  numbered: number;
}

/** What the book's pages are called now: the owner's correction if there is one, else the stored labels. */
export function effectiveLabels(db: Db, bookId: string): { summary: LabelSummary; labels: string[] } | null {
  const status = db.prepare("SELECT source, pages, numbered FROM page_label_status WHERE book_id = ?").get(bookId) as StatusRow | undefined;
  const ov = db.prepare("SELECT first, roman FROM page_label_override WHERE book_id = ?").get(bookId) as { first: number; roman: number } | undefined;
  const pages = status?.pages ?? (db.prepare("SELECT page_count FROM books WHERE id = ?").get(bookId) as { page_count: number | null } | undefined)?.page_count ?? 0;
  if (!status && !ov) return null;
  if (ov && pages) {
    const labels = overrideLabels(pages, ov.first, !!ov.roman).map((l) => l ?? "");
    return { summary: { source: "manual", pages, numbered: labels.filter(Boolean).length, override: { first: ov.first, roman: !!ov.roman } }, labels };
  }
  if (!status) return null;
  const labels = Array<string>(status.pages).fill("");
  for (const r of db.prepare("SELECT page, label FROM page_labels WHERE book_id = ?").all(bookId) as { page: number; label: string }[]) labels[r.page - 1] = r.label;
  return { summary: { source: status.source, pages: status.pages, numbered: status.numbered, override: null }, labels };
}

export function setLabelOverride(db: Db, bookId: string, first: number, roman: boolean): void {
  db.prepare("INSERT INTO page_label_override (book_id, first, roman) VALUES (?, ?, ?) ON CONFLICT(book_id) DO UPDATE SET first = excluded.first, roman = excluded.roman").run(bookId, first, roman ? 1 : 0);
}

export function clearLabelOverride(db: Db, bookId: string): void {
  db.prepare("DELETE FROM page_label_override WHERE book_id = ?").run(bookId);
}

function saveLabels(db: Db, bookId: string, source: StatusRow["source"], pages: number, labels: (string | null)[] | null) {
  db.transaction(() => {
    db.prepare("DELETE FROM page_labels WHERE book_id = ?").run(bookId);
    const ins = db.prepare("INSERT INTO page_labels (book_id, page, label) VALUES (?, ?, ?)");
    let numbered = 0;
    labels?.forEach((l, i) => l && (ins.run(bookId, i + 1, l), numbered++));
    db.prepare(
      `INSERT INTO page_label_status (book_id, source, pages, numbered) VALUES (?, ?, ?, ?)
       ON CONFLICT(book_id) DO UPDATE SET source = excluded.source, pages = excluded.pages, numbered = excluded.numbered`,
    ).run(bookId, source, pages, numbered);
  })();
}

/** The text of each page from the page-text rows, in order ("" for pages without any). */
function pageTextOf(db: Db, bookId: string, pages: number): string[] {
  const out = Array<string>(pages).fill("");
  for (const r of db.prepare("SELECT CAST(page AS INTEGER) AS page, text FROM page_text WHERE book_id = ?").all(bookId) as { page: number; text: string }[]) {
    if (r.page >= 1 && r.page <= pages) out[r.page - 1] = r.text;
  }
  return out;
}

type PdfJs = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
let pdfjs: Promise<PdfJs> | undefined;
const loadPdfJs = () => (pdfjs ??= import("pdfjs-dist/legacy/build/pdf.mjs"));

/** Works out and stores the labels of one PDF: its own /PageLabels, else detection over the stored page text. */
export async function storePageLabels(db: Db, bookId: string, data: Buffer): Promise<{ source: StatusRow["source"]; numbered: number }> {
  const { getDocument } = await loadPdfJs();
  const doc = await getDocument({ data: new Uint8Array(data), disableFontFace: true, useSystemFonts: false, verbosity: 0 }).promise;
  let pages = 0;
  let own: (string | null)[] | null = null;
  try {
    pages = doc.numPages;
    own = usePdfLabels(await doc.getPageLabels().catch(() => null), pages);
  } finally {
    await doc.loadingTask.destroy();
  }
  let source: StatusRow["source"] = "none";
  let labels = own;
  if (own) source = "pdf";
  else {
    labels = detectLabels(pageTextOf(db, bookId, pages));
    if (labels) source = "detected";
  }
  if (db.prepare("SELECT 1 FROM books WHERE id = ?").get(bookId)) saveLabels(db, bookId, source, pages, labels);
  return { source, numbered: labels?.filter(Boolean).length ?? 0 };
}

/** Job step (#76): after the page text exists, find the book's printed page numbers. */
export const pageLabelsStep: JobStep = {
  name: "page-labels",
  version: 1,
  appliesTo: (b) => b.format === "pdf",
  async run(ctx) {
    const r = await storePageLabels(ctx.db, ctx.book.id, await ctx.read());
    return { status: r.source === "none" ? "skipped" : "done", note: r.source === "none" ? "no printed numbers found" : `${r.source}: ${r.numbered} numbered` };
  },
};

// ---------- routes ----------

export function registerLabelRoutes(app: FastifyInstance, db: Db) {
  const book = (id: string) => !!db.prepare("SELECT 1 FROM books WHERE id = ?").get(id);

  // The label of every page ("" = unnumbered) and where they came from. Null when the book has none yet.
  app.get<{ Params: { id: string } }>("/api/books/:id/page-labels", async (req, reply) => {
    if (!book(req.params.id)) return reply.code(404).send({ error: "Not found" });
    const e = effectiveLabels(db, req.params.id);
    return e ? { ...e.summary, labels: e.labels } : { source: "none", pages: 0, numbered: 0, override: null, labels: [] };
  });

  // The owner's correction: printed page 1 is PDF page `first`; `roman` numbers the pages before it i, ii, iii…
  app.put<{ Params: { id: string }; Body: { first: number; roman?: boolean } }>(
    "/api/books/:id/page-labels",
    { schema: { body: { type: "object", required: ["first"], properties: { first: { type: "integer", minimum: 1, maximum: 100000 }, roman: { type: "boolean" } }, additionalProperties: false } } },
    async (req, reply) => {
      if (!book(req.params.id)) return reply.code(404).send({ error: "Not found" });
      setLabelOverride(db, req.params.id, req.body.first, !!req.body.roman);
      const e = effectiveLabels(db, req.params.id);
      return e ? { ...e.summary, labels: e.labels } : reply.code(409).send({ error: "This book has no pages to number" });
    },
  );

  // Back to the PDF's own labels, or the detected ones.
  app.delete<{ Params: { id: string } }>("/api/books/:id/page-labels", async (req, reply) => {
    if (!book(req.params.id)) return reply.code(404).send({ error: "Not found" });
    clearLabelOverride(db, req.params.id);
    return reply.code(204).send();
  });
}
