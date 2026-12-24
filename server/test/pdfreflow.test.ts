import assert from "node:assert/strict";
import { test } from "node:test";
// PDF reflow (#16) lives in the web package as pure functions; tested here because this is the repo's test runner.
import {
  blocksToHtml,
  bodySize,
  joinText,
  linesOf,
  pageOnScreen,
  planSections,
  reflowPages,
  runFromItem,
  sectionOf,
  type Block,
  type PageText,
  type TextRun,
} from "../../web/src/lib/pdfReflow.ts";
import { makePdf } from "./pdfFixtures.js";

/** A synthetic page: one run per line, 11 pt, 14 pt apart from y = 700 down, unless a line says otherwise. */
interface L {
  t: string;
  x?: number;
  size?: number;
  y?: number;
  /** Width of the line; by default about half an em per character from x. */
  w?: number;
}
function page(n: number, lines: (string | L)[], opts: { header?: string; footer?: string } = {}): PageText {
  const runs: TextRun[] = [];
  let y = 700;
  if (opts.header) runs.push({ str: opts.header, x: 72, y: 760, w: 200, size: 9, eol: true });
  for (const raw of lines) {
    const l = typeof raw === "string" ? { t: raw } : raw;
    const size = l.size ?? 11;
    const x = l.x ?? 72;
    if (l.y !== undefined) y = l.y;
    runs.push({ str: l.t, x, y, w: l.w ?? Math.min(468, l.t.length * size * 0.5), size, eol: true });
    y -= size * 1.3;
  }
  if (opts.footer) runs.push({ str: opts.footer, x: 300, y: 40, w: 12, size: 9, eol: true });
  return { page: n, width: 612, height: 792, runs };
}
/** A full-width line of body text (ends at the right margin, x 540). */
const full = (t: string, x = 72): L => ({ t, x, w: 540 - x });
const text = (b: Block) => b.parts.filter((p): p is string => typeof p === "string").join("");
const pagesIn = (b: Block) => b.parts.filter((p) => typeof p !== "string").map((p) => (p as { page: number }).page);

test("runs become lines: same baseline joins, a gap gets a space, eol and a new baseline split", () => {
  const lines = linesOf([
    { str: "Hello", x: 72, y: 700, w: 26, size: 11 },
    { str: "world", x: 102, y: 700, w: 27, size: 11 }, // placed apart, no space in the text
    { str: "1", x: 130, y: 704, w: 4, size: 6, eol: true }, // a footnote mark, a little higher
    { str: "", x: 0, y: 0, w: 0, size: 0, eol: true },
    { str: "Next line", x: 72, y: 686, w: 45, size: 11 },
    { str: "   ", x: 120, y: 686, w: 5, size: 11 },
  ]);
  assert.deepEqual(
    lines.map((l) => [l.text, l.y, l.size]),
    [
      ["Hello world1", 700, 11],
      ["Next line", 686, 11],
    ],
  );
});

test("pdf.js items: rotated or mirrored text is skipped, the origin is moved to the page corner", () => {
  assert.deepEqual(runFromItem({ str: "Hi", transform: [12, 0, 0, 12, 100, 200], width: 10, height: 12, hasEOL: true }, [0, 50]), { str: "Hi", x: 100, y: 150, w: 10, size: 12, eol: true });
  assert.equal(runFromItem({ str: "Spine", transform: [0, 12, -12, 0, 20, 300], width: 30, height: 12 }), null);
  assert.equal(runFromItem({ type: "beginMarkedContent" }), null);
});

test("line joining: hyphenated words are rejoined, real hyphens and dashes kept", () => {
  assert.equal(joinText("an exam-", "ple"), "an example");
  assert.equal(joinText("Jean-", "Paul"), "Jean-Paul");
  assert.equal(joinText("the year 1999-", "2000"), "the year 1999-2000");
  assert.equal(joinText("soft\u00ad", "ware"), "software");
  assert.equal(joinText("wait—", "what"), "wait—what");
  assert.equal(joinText("one line", "and the next"), "one line and the next");
  assert.equal(joinText("", "start"), "start");
});

test("paragraphs: wrapped lines join; a short last line, an indent or a blank line starts a new one", () => {
  const blocks = reflowPages([
    page(1, [
      full("The first paragraph runs across the whole width of the page and"),
      full("keeps going on a second line where it finally comes to an end."),
      { t: "Short last line." },
      full("An indented paragraph starts a little to the right of the margin", 90),
      full("and wraps back to the margin on its next line, as books do it."),
      { t: "Done." },
      { t: "After a blank line, a new paragraph starts even without indent.", y: 560, w: 468 },
      full("- a list item"),
      full("- another list item"),
    ]),
  ]);
  assert.deepEqual(
    blocks.map((b) => [b.kind, text(b)]),
    [
      ["p", "The first paragraph runs across the whole width of the page and keeps going on a second line where it finally comes to an end. Short last line."],
      ["p", "An indented paragraph starts a little to the right of the margin and wraps back to the margin on its next line, as books do it. Done."],
      ["p", "After a blank line, a new paragraph starts even without indent."],
      ["p", "- a list item"],
      ["p", "- another list item"],
    ],
  );
  assert.deepEqual(pagesIn(blocks[0]!), [1], "the page marker sits before the first words");
});

test("hyphenation at the end of a line and across a page break", () => {
  const blocks = reflowPages([
    page(1, [full("A paragraph that ends its first line with a hyphen-"), full("ated word, then runs on to the very end of the page in exam-")]),
    page(2, [full("ple, and finishes here on the next page with a final line."), { t: "The end." }]),
  ]);
  assert.equal(blocks.length, 1, "one paragraph across the page break");
  assert.equal(text(blocks[0]!), "A paragraph that ends its first line with a hyphenated word, then runs on to the very end of the page in example, and finishes here on the next page with a final line. The end.");
  // Page 2's marker sits inside the paragraph, right before "ple": the rejoined word straddles it.
  const parts = blocks[0]!.parts;
  const at = parts.findIndex((p) => typeof p !== "string" && p.page === 2);
  assert.ok(at > 0);
  assert.ok((parts[at - 1] as string).endsWith(" exam"), JSON.stringify(parts[at - 1]));
  assert.ok((parts[at + 1] as string).startsWith("ple,"));
});

test("a paragraph that ends at the foot of a page doesn't run into the next page's", () => {
  const blocks = reflowPages([page(1, [full("Line one of a paragraph that fills the line all the way across."), { t: "It ends here." }]), page(2, [full("A new paragraph on the next page, which starts at the margin and"), full("fills its lines.")])]);
  assert.deepEqual(blocks.map(text), ["Line one of a paragraph that fills the line all the way across. It ends here.", "A new paragraph on the next page, which starts at the margin and fills its lines."]);
});

test("running headers, footers and page numbers are dropped; text near the edge that isn't repeated stays", () => {
  const body = (n: number) => [full(`Body text of page ${n} which is long enough to fill the line across.`), { t: "End." }];
  const pages = [1, 2, 3, 4].map((n) => page(n, body(n), { header: n % 2 ? "A Book Title" : "Chapter Three: The Middle", footer: String(n + 10) }));
  // A line in the top band that appears once is not a header.
  pages[2]!.runs.push({ str: "An epigraph near the top", x: 72, y: 740, w: 120, size: 11, eol: true });
  const out = reflowPages(pages).map(text).join(" | ");
  assert.ok(!out.includes("A Book Title"), out);
  assert.ok(!out.includes("Chapter Three"), out);
  assert.ok(!/\b1[1-4]\b/.test(out), out);
  assert.ok(out.includes("An epigraph near the top"), out);
  // "Page 7 of 90" and "- 12 -" style page numbers go even on a single page.
  const one = reflowPages([page(1, body(1), { footer: "Page 7 of 90" })]);
  assert.ok(!one.map(text).join(" ").includes("Page 7"), JSON.stringify(one));
  const two = reflowPages([page(1, body(1), { footer: "- 12 -" })]);
  assert.ok(!two.map(text).join(" ").includes("12"));
});

test("headings come from font size; a wrapped heading stays one heading", () => {
  const blocks = reflowPages([
    page(1, [
      { t: "Part One", size: 24 },
      { t: "A Chapter Title That Is Long", size: 16 },
      { t: "Enough To Wrap", size: 16 },
      full("Body text set in the normal size, which most of the characters on"),
      full("this page use, so it is the body size and not a heading at all."),
      { t: "A smaller heading", size: 13 },
      full("More body text that follows the small heading for a while and"),
      { t: "stops." },
    ]),
  ]);
  assert.deepEqual(
    blocks.map((b) => [b.kind, text(b)]),
    [
      ["h1", "Part One"],
      ["h2", "A Chapter Title That Is Long Enough To Wrap"],
      ["p", "Body text set in the normal size, which most of the characters on this page use, so it is the body size and not a heading at all."],
      ["h3", "A smaller heading"],
      ["p", "More body text that follows the small heading for a while and stops."],
    ],
  );
  assert.equal(bodySize([{ text: "x".repeat(100), x: 0, xEnd: 0, y: 0, size: 10.2 }, { text: "big", x: 0, xEnd: 0, y: 0, size: 20 }]), 10);
});

test("footnotes wait until the paragraph they interrupt has ended", () => {
  const blocks = reflowPages([
    page(1, [full("A paragraph with a note mark1 that carries on to the bottom of the"), full("page and onto the next one without a break in the middle of it"), { t: "1 The footnote itself, in small type.", size: 8, y: 90 }]),
    page(2, [full("where it carries on and finally ends with this last line of text."), { t: "Fin." }]),
  ]);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ["p", "note"],
  );
  assert.ok(text(blocks[0]!).includes("of it where it carries on"));
  assert.equal(text(blocks[1]!), "1 The footnote itself, in small type.");
});

test("a page without text gets a quiet note and keeps its marker", () => {
  const blocks = reflowPages([page(1, [full("Text on the first page that ends with a full stop at the end."), { t: "End." }]), { page: 2, width: 612, height: 792, runs: [] }, page(3, [{ t: "Third." }])]);
  assert.deepEqual(blocks.map((b) => [b.kind, pagesIn(b)]), [["p", [1]], ["blank", [2]], ["p", [3]]]);
  const html = blocksToHtml(blocks);
  assert.ok(html.includes('<span class="reflow-page" id="pdf-page-2" data-page="2"></span>Page 2 has no text.'), html);
  assert.ok(blocksToHtml([{ kind: "p", parts: ["<b>&"] }]).includes("&lt;b&gt;&amp;"), "text is escaped");
});

test("sections: runs of pages, new ones at chapter starts, every page in exactly one", () => {
  assert.deepEqual(planSections(25, [], 10), [[1, 10], [11, 20], [21, 25]]);
  assert.deepEqual(planSections(25, [1, 5, 9, 30], 10), [[1, 4], [5, 8], [9, 18], [19, 25]]);
  assert.deepEqual(planSections(1), [[1, 1]]);
  assert.deepEqual(planSections(0), [[1, 1]]);
  const plan = planSections(900, [3, 40, 41, 200]);
  let next = 1;
  for (const [a, b] of plan) (assert.equal(a, next), assert.ok(b >= a && b - a < 10), (next = b + 1));
  assert.equal(next, 901);
  for (const p of [1, 2, 3, 39, 40, 41, 42, 199, 200, 555, 900]) {
    const s = plan[sectionOf(plan, p)]!;
    assert.ok(s[0] <= p && p <= s[1], `page ${p} in ${s}`);
  }
  assert.equal(sectionOf(plan, 5000), plan.length - 1);
});

test("page on screen: the page that starts on screen, else the one running from before; a jump target wins", () => {
  const m = (pairs: [number, -1 | 0 | 1][]) => pairs.map(([page, at]) => ({ page, at }));
  assert.equal(pageOnScreen(m([[11, -1], [12, 0], [13, 1]]), 11), 12, "page 12 starts on this screen");
  assert.equal(pageOnScreen(m([[11, -1], [12, -1], [13, 1]]), 11), 12, "the middle of page 12");
  assert.equal(pageOnScreen(m([[11, 0], [12, 0]]), 11), 11, "two short pages on screen: the first");
  assert.equal(pageOnScreen(m([[11, 0], [12, 0]]), 11, 12), 12, "just jumped to 12, which shares the screen with 11's end");
  assert.equal(pageOnScreen(m([[11, -1], [12, 1]]), 11, 12), 11, "the jump target scrolled away");
  assert.equal(pageOnScreen([], 31), 31);
});

test("real pdf.js text: header, footer and paragraphs from a generated PDF", async () => {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const pdf = makePdf([
    { header: "Running Title", footer: "1", lines: ["Chapter one opens with a line of text that is long enough to-", "day, and keeps on going."] },
    { header: "Running Title", footer: "2", lines: ["The second page has its own paragraph.", "It is short."] },
    { header: "Running Title", footer: "3", lines: ["Third page."] },
  ]);
  const doc = await getDocument({ data: new Uint8Array(pdf), disableFontFace: true, useSystemFonts: false, verbosity: 0 }).promise;
  try {
    const pages: PageText[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const p = await doc.getPage(n);
      const [x0, y0, x1, y1] = p.view as [number, number, number, number];
      const content = await p.getTextContent();
      pages.push({ page: n, width: x1 - x0, height: y1 - y0, runs: content.items.map((it) => runFromItem(it, [x0, y0])).filter((r): r is TextRun => !!r) });
    }
    const blocks = reflowPages(pages);
    const all = blocks.map(text).join(" | ");
    assert.ok(!all.includes("Running Title"), all);
    assert.ok(!/\| [123]\b|^[123] /.test(all), all);
    assert.ok(all.includes("long enough to-day") || all.includes("long enough today"), all);
    assert.deepEqual(blocks.flatMap(pagesIn), [1, 2, 3], "every page has its marker, in order");
  } finally {
    await doc.loadingTask.destroy();
  }
});
