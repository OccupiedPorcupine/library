/**
 * PDF text reflow (#16): rebuilds paragraphs and headings from the positioned text runs pdf.js gives
 * for each page (`getTextContent()`), so a text PDF can be read like an EPUB, in the reader's own
 * font, size, margins and theme. Best effort: columns, tables, maths and pictures don't survive.
 *
 * Pure functions only (no DOM, no pdf.js), so they are unit-tested with synthetic runs. The book object
 * that loads pages on demand and feeds them through here is `pdfReflowBook.ts`.
 *
 * Locators never change (#77): every page's text starts with a marker carrying its physical page
 * number, and that is what progress, bookmarks and "go to page" use in reflow.
 */

/** One run of text on a page, in PDF points from the page's bottom-left corner (y goes up). */
export interface TextRun {
  str: string;
  /** Left end of the run's baseline. */
  x: number;
  y: number;
  /** Width of the run. */
  w: number;
  /** Font size (the text's height). */
  size: number;
  /** pdf.js says the line ends after this run. */
  eol?: boolean;
}

export interface PageText {
  page: number;
  width: number;
  height: number;
  runs: TextRun[];
}

export interface Line {
  text: string;
  x: number;
  xEnd: number;
  y: number;
  size: number;
}

/** A page marker inside the text: where physical page `page` starts. */
export interface Marker {
  page: number;
}
export type BlockKind = "p" | "h1" | "h2" | "h3" | "note" | "blank";
export interface Block {
  kind: BlockKind;
  parts: (string | Marker)[];
}

/** pdf.js text item (the fields used here) to a run; null for marked content and rotated or mirrored text. */
export function runFromItem(it: object, origin: [number, number] = [0, 0]): TextRun | null {
  const item = it as { str?: string; transform?: number[]; width?: number; height?: number; hasEOL?: boolean };
  if (typeof item.str !== "string" || !item.transform) return null;
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = item.transform;
  // Vertical or rotated text (spine titles, margin stamps, watermarks) isn't part of the running text.
  if (a <= 0 || d <= 0 || Math.abs(b) > a * 0.1 || Math.abs(c) > d * 0.1) return item.hasEOL && !item.str ? { str: "", x: e, y: f, w: 0, size: 0, eol: true } : null;
  return { str: item.str, x: e - origin[0], y: f - origin[1], w: item.width ?? 0, size: Math.hypot(c, d) || item.height || 0, eol: !!item.hasEOL };
}

const WS = /\s/;

/** Runs to lines, in the order the page draws them: a new line where the baseline moves or pdf.js marks an end of line. */
export function linesOf(runs: TextRun[]): Line[] {
  const out: Line[] = [];
  let cur: { text: string; x: number; xEnd: number; y: number; size: number; main: number; closed: boolean } | null = null;
  const close = () => {
    if (cur && cur.text.trim()) out.push({ text: cur.text.replace(/\s+/g, " ").trim(), x: cur.x, xEnd: cur.xEnd, y: cur.y, size: cur.size });
    cur = null;
  };
  for (const r of runs) {
    if (!r.str) {
      if (r.eol && cur) cur.closed = true;
      continue;
    }
    const blank = !r.str.trim();
    if (cur && !cur.closed && Math.abs(r.y - cur.y) <= 0.5 * Math.max(r.size, cur.size)) {
      const gap = r.x - cur.xEnd;
      // pdf.js often leaves out the spaces between words that were placed apart: put one back.
      if ((gap > 0.15 * cur.size || gap < -cur.size) && !WS.test(cur.text.slice(-1)) && !WS.test(r.str[0]!)) cur.text += " ";
      cur.text += r.str;
      cur.xEnd = Math.max(cur.xEnd, r.x + r.w);
      cur.x = Math.min(cur.x, r.x);
      // The line's size and baseline are its longest run's: a drop cap or a footnote number doesn't change them.
      const len = r.str.trim().length;
      if (len > cur.main) (cur.main = len), (cur.size = r.size), (cur.y = r.y);
    } else {
      close();
      if (blank) continue;
      cur = { text: r.str, x: r.x, xEnd: r.x + r.w, y: r.y, size: r.size, main: r.str.trim().length, closed: false };
    }
    if (r.eol && cur) cur.closed = true;
  }
  close();
  return out;
}

/** Part of the page, top and bottom, where running headers, footers and page numbers live. */
const EDGE = 0.1;
const PAGE_NUMBER = /^(page\s+)?[-–—\s]*(\d{1,4}|[ivxlcdm]{1,7})[-–—\s]*((of|\/)\s*\d{1,4})?$/i;
const shape = (s: string) => s.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();

/** Running headers and footers: page numbers near the top or bottom edge, and edge lines repeated on several pages. */
export function dropHeadersFooters(pages: { page: PageText; lines: Line[] }[]): Line[][] {
  const edges = pages.map(({ page, lines }) => {
    const top = lines.filter((l) => l.y > page.height * (1 - EDGE)).sort((a, b) => b.y - a.y).slice(0, 2);
    const bottom = lines.filter((l) => l.y < page.height * EDGE).sort((a, b) => a.y - b.y).slice(0, 2);
    return new Set([...top, ...bottom]);
  });
  const seen = new Map<string, number>();
  for (const set of edges) for (const s of new Set([...set].map((l) => shape(l.text)))) seen.set(s, (seen.get(s) ?? 0) + 1);
  const withText = pages.filter((p) => p.lines.length).length;
  const repeated = (l: Line) => {
    const n = seen.get(shape(l.text)) ?? 0;
    return n >= 2 && n >= Math.ceil(withText * 0.3);
  };
  return pages.map(({ lines }, i) => lines.filter((l) => !(edges[i]!.has(l) && (PAGE_NUMBER.test(l.text) || repeated(l)))));
}

/** The body text's font size: the size most characters are set in. */
export function bodySize(lines: Line[]): number {
  const count = new Map<number, number>();
  for (const l of lines) {
    const k = Math.round(l.size * 2) / 2;
    count.set(k, (count.get(k) ?? 0) + l.text.length);
  }
  let best = 0;
  let bestN = -1;
  for (const [k, n] of count) if (n > bestN || (n === bestN && k < best)) (best = k), (bestN = n);
  return best || 10;
}

/** A heading level from a line's size against the body's, or null for body text. */
export function headingLevel(l: Line, body: number): "h1" | "h2" | "h3" | null {
  if (l.text.length > 120) return null;
  const r = l.size / body;
  return r >= 1.8 ? "h1" : r >= 1.35 ? "h2" : r >= 1.15 ? "h3" : null;
}

const BULLET = /^([•◦▪●○‣∙·*–-]\s|\(?\d{1,3}[.)]\s|\(?[a-z][.)]\s)/;
const ENDS_SENTENCE = /[.!?:;…"”’)\]]$/;
const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
};

/** Joins the next line's text onto a paragraph: hyphenated words are put back together, other lines get a space. */
export function joinText(prev: string, next: string): string {
  if (!prev) return next;
  if (prev.endsWith("\u00ad")) return prev.slice(0, -1) + next;
  // "exam-" + "ple" is one word broken at the line end; "Jean-" + "Paul" keeps its hyphen.
  if (/\p{L}[-\u2010]$/u.test(prev) && /^\p{Ll}/u.test(next)) return prev.slice(0, -1) + next;
  if (/[\p{L}\p{N}][-\u2010]$/u.test(prev)) return prev + next;
  if (/[–—/]$/.test(prev)) return prev + next;
  return `${prev} ${next}`;
}

/**
 * The pages' text as blocks: headings, paragraphs (joined across lines and pages), footnotes and
 * a marker where each page starts. Pages are a consecutive run, in order.
 */
export function reflowPages(pages: PageText[]): Block[] {
  const raw = pages.map((page) => ({ page, lines: linesOf(page.runs) }));
  const kept = dropHeadersFooters(raw);
  const body = bodySize(kept.flat());
  const blocks: Block[] = [];
  let open: Block | null = null;
  // Markers wait for the next text, so each sits right where its page's first words are.
  let markers: Marker[] = [];
  // Footnotes (small text at the foot of a page) wait until the paragraph they interrupt has ended.
  let notes: Block[] = [];
  let prev: { line: Line; left: number; right: number; spacing: number; heading: string | null } | null = null;

  const put = (b: Block, text: string) => {
    let i = b.parts.length - 1;
    while (i >= 0 && typeof b.parts[i] !== "string") i--;
    if (markers.length) {
      // A page that starts mid-word ("exam-" | "ple") still gets its marker before the joined word.
      b.parts.push(...markers);
      markers = [];
    }
    if (i < 0) return void b.parts.push(text);
    const last = b.parts[i] as string;
    const joined = joinText(last, text);
    if (i === b.parts.length - 1) b.parts[i] = joined;
    else if (joined.startsWith(last)) b.parts.push(joined.slice(last.length));
    else {
      // The hyphen came off the end of the earlier text: drop it there, keep the rest after the markers.
      b.parts[i] = last.slice(0, -1);
      b.parts.push(text);
    }
  };
  const end = () => {
    open = null;
    if (notes.length) (blocks.push(...notes), (notes = []));
  };
  const start = (kind: BlockKind) => {
    end();
    open = { kind, parts: [] };
    blocks.push(open);
    return open;
  };

  raw.forEach(({ page }, pi) => {
    const lines = kept[pi]!;
    markers.push({ page: page.page });
    if (!raw[pi]!.lines.length) {
      // Nothing to read on this page (a picture, a plate, a blank page): say so, quietly.
      end();
      const b: Block = { kind: "blank", parts: [...markers, `Page ${page.page} has no text.`] };
      markers = [];
      blocks.push(b);
      return;
    }
    const bodyLines = lines.filter((l) => !headingLevel(l, body) && Math.abs(l.size - body) <= body * 0.15);
    // The text column a line sits in: its left edge (lines starting up to a few ems further left) and
    // its right edge (the furthest any line from that edge reaches). One column on most pages; two
    // columns at least don't turn every line into a paragraph of its own.
    const colLeft = (x: number) => Math.min(x, ...bodyLines.filter((l) => l.x <= x + 0.5 && l.x >= x - body * 4).map((l) => l.x));
    const colRight = (x: number) => {
      const from = colLeft(x);
      return Math.max(x, ...bodyLines.filter((l) => l.x >= from - 0.5 && l.x <= from + body * 4).map((l) => l.xEnd));
    };
    const gaps: number[] = [];
    for (let i = 1; i < bodyLines.length; i++) {
      const dy = bodyLines[i - 1]!.y - bodyLines[i]!.y;
      if (dy > 0 && dy < body * 3) gaps.push(dy);
    }
    const spacing = median(gaps) || body * 1.25;
    // Small text after the last body line at the foot of the page: footnotes.
    let lastBody = -1;
    lines.forEach((l, i) => l.size > body * 0.88 && (lastBody = i));
    const isNote = (i: number) => i > lastBody && lines[i]!.size <= body * 0.88 && lines[i]!.y < page.height * 0.4;

    lines.forEach((line, i) => {
      if (isNote(i)) {
        const b: Block = { kind: "note", parts: [] };
        const last = notes[notes.length - 1];
        // A footnote's wrapped lines continue it; a new number or symbol starts the next one.
        if (last && i > 0 && isNote(i - 1) && !/^(\d{1,3}|[*†‡§])\s?\S/.test(line.text)) put(last, line.text);
        else (b.parts.push(line.text), notes.push(b));
        return;
      }
      const level = headingLevel(line, body);
      if (level) {
        const p = prev;
        // A heading that wraps onto a second line is still one heading.
        if (open && open.kind === level && p?.heading === level && Math.abs(p.line.size - line.size) <= line.size * 0.1 && p.line.y - line.y > 0 && p.line.y - line.y < line.size * 2.2) put(open, line.text);
        else put(start(level), line.text);
        prev = { line, left: line.x, right: line.xEnd, spacing, heading: level };
        return;
      }
      let newPara = !open || open.kind !== "p" || !prev || !!prev.heading;
      if (!newPara && prev) {
        const samePage = i > 0 && prev.line === lines[i - 1];
        const dy = prev.line.y - line.y;
        const width = Math.max(1, prev.right - prev.left);
        const short = prev.right - prev.line.xEnd;
        if (samePage && dy > 0 && dy > prev.spacing * 1.45) newPara = true; // a blank line between
        else if (line.x > colLeft(line.x) + body * 0.8 && prev.line.x <= prev.left + body * 0.4) newPara = true; // first-line indent
        else if (BULLET.test(line.text)) newPara = true; // a list item
        else if (Math.abs(line.size - prev.line.size) > body * 0.15) newPara = true; // a change of size (a quote, a caption)
        else if (short > width * 0.4 || (short > width * 0.12 && ENDS_SENTENCE.test(prev.line.text))) newPara = true; // the last line of a paragraph
      }
      if (newPara) put(start(line.size <= body * 0.88 ? "note" : "p"), line.text);
      else put(open!, line.text);
      prev = { line, left: colLeft(line.x), right: colRight(line.x), spacing, heading: null };
    });
  });
  end();
  // Pages at the very end with no text after them still need their markers.
  if (markers.length) blocks.push({ kind: "p", parts: markers });
  return blocks;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const markerId = (page: number) => `pdf-page-${page}`;

/** Blocks to the body of a section's HTML. */
export function blocksToHtml(blocks: Block[]): string {
  const tag: Record<BlockKind, [string, string]> = {
    p: ["<p>", "</p>"],
    h1: ["<h1>", "</h1>"],
    h2: ["<h2>", "</h2>"],
    h3: ["<h3>", "</h3>"],
    note: ['<p class="reflow-note">', "</p>"],
    blank: ['<p class="reflow-blank">', "</p>"],
  };
  return blocks
    .map((b) => {
      const inner = b.parts.map((p) => (typeof p === "string" ? esc(p) : `<span class="reflow-page" id="${markerId(p.page)}" data-page="${p.page}"></span>`)).join("");
      return tag[b.kind][0] + inner + tag[b.kind][1];
    })
    .join("\n");
}

/** Pages per section at most: a section is extracted in one go when foliate opens it. */
export const MAX_SECTION_PAGES = 10;

/**
 * Cuts the book into sections of consecutive pages: a new one where a chapter starts (the PDF's outline)
 * and at least every `max` pages, so opening a 900-page book extracts one small run, not the whole file.
 */
export function planSections(pages: number, breaks: number[] = [], max = MAX_SECTION_PAGES): [number, number][] {
  const starts = new Set(breaks.filter((p) => p > 1 && p <= pages));
  const out: [number, number][] = [];
  let from = 1;
  for (let p = 2; p <= pages + 1; p++) {
    if (p === pages + 1 || starts.has(p) || p - from >= max) {
      out.push([from, p - 1]);
      from = p;
    }
  }
  return out.length ? out : [[1, Math.max(1, pages)]];
}

/** The section that holds a page (clamped to the book). */
export function sectionOf(plan: [number, number][], page: number): number {
  let lo = 0;
  let hi = plan.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (plan[mid]![0] <= page) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Which physical page the screen shows, from the page markers in its section and where each is
 * relative to the visible text (-1 before it, 0 on screen, 1 after it). The page that starts on screen
 * counts (so page N in page view and the start of page N in reflow are the same place), else the one
 * still running from before. `pinned` (a page just jumped to) wins while it is on screen.
 */
export function pageOnScreen(markers: { page: number; at: -1 | 0 | 1 }[], fallback: number, pinned?: number | null): number {
  if (pinned != null && markers.some((m) => m.page === pinned && m.at === 0)) return pinned;
  const shown = markers.find((m) => m.at === 0);
  if (shown) return shown.page;
  let before: number | null = null;
  for (const m of markers) if (m.at < 0) before = m.page;
  return before ?? fallback;
}
