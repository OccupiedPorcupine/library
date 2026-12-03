import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import { BookJobs } from "../src/jobs.js";
import { BOOK_STEPS } from "../src/jobSteps.js";
import { detectLabels, fromRoman, overrideLabels, toRoman, usePdfLabels } from "../src/pageLabels.js";
import { makePdf, type FixturePage } from "./pdfFixtures.js";
import { signIn, testConfig } from "./helpers.js";

/** Body text for a page that has `foot` printed at the bottom (or `head` at the top). */
const body = (i: number, num?: string, where: "foot" | "head" = "foot") => {
  const text = `Some prose about topic ${i * 7} and more words on this page of the book`;
  return num ? (where === "foot" ? `${text} ${num}` : `${num} ${text}`) : text;
};

test("roman numerals", () => {
  assert.deepEqual([1, 4, 9, 14, 40, 49].map(toRoman), ["i", "iv", "ix", "xiv", "xl", "xlix"]);
  assert.equal(fromRoman("xiv"), 14);
  assert.equal(fromRoman("XIV"), 14);
  assert.equal(fromRoman("iiii"), null);
  assert.equal(fromRoman("mix") , 1009, "a valid numeral, even if it reads like a word (detection filters on size)");
  assert.equal(fromRoman("hello"), null);
});

test("detection: a plain offset, numbers at the bottom of each page", () => {
  // 3 unnumbered pages (cover, title, blurb), then printed page 1 on PDF page 4.
  const texts = Array.from({ length: 40 }, (_, k) => (k < 3 ? body(k) : body(k, String(k + 1 - 3))));
  const labels = detectLabels(texts)!;
  assert.deepEqual(labels.slice(0, 5), [null, null, null, "1", "2"]);
  assert.equal(labels[39], "37");
});

test("detection: numbers at the top, roman front matter, and an unnumbered insert of plates", () => {
  const texts: string[] = [];
  const push = (t: string) => texts.push(t);
  push(body(1)); // cover
  push(body(2)); // title page
  for (let r = 1; r <= 6; r++) push(body(2 + r, toRoman(r), "head")); // i..vi
  const firstArabic = texts.length + 1; // printed page 1
  for (let a = 1; a <= 24; a++) push(body(10 + a, String(a), "head")); // 1..24
  for (let p = 0; p < 3; p++) push(body(40 + p)); // three plates, no numbers
  for (let a = 25; a <= 50; a++) push(body(50 + a, String(a), "head")); // numbering carries on
  const labels = detectLabels(texts)!;
  assert.deepEqual(labels.slice(0, 2), [null, null]);
  assert.deepEqual(labels.slice(2, 8), ["i", "ii", "iii", "iv", "v", "vi"]);
  assert.equal(labels[firstArabic - 1], "1");
  assert.equal(labels[firstArabic + 22], "24");
  assert.deepEqual(labels.slice(firstArabic + 23, firstArabic + 26), [null, null, null], "the plates have no number");
  assert.equal(labels[firstArabic + 26], "25");
  assert.equal(labels[texts.length - 1], "50");
});

test("detection: two equally long runs either side of an insert still count as a majority", () => {
  const texts = [...Array.from({ length: 20 }, (_, k) => body(k, String(k + 1))), body(0), body(1), ...Array.from({ length: 20 }, (_, k) => body(k, String(k + 21)))];
  const labels = detectLabels(texts)!;
  assert.equal(labels[0], "1");
  assert.deepEqual(labels.slice(20, 22), [null, null]);
  assert.equal(labels[22], "21");
});

test("detection: gives up when the numbers don't line up, and on scans", () => {
  const noise = Array.from({ length: 30 }, (_, k) => body(k, String((k * 37) % 91 + 1)));
  assert.equal(detectLabels(noise), null);
  assert.equal(detectLabels(Array(20).fill("")), null, "no text layer: no detection");
  assert.equal(detectLabels(Array.from({ length: 30 }, (_, k) => body(k))), null, "no numbers at all");
});

test("the PDF's own labels are used when they make sense", () => {
  const own = ["", "", "i", "ii", "iii", ...Array.from({ length: 12 }, (_, k) => String(k + 1))];
  assert.deepEqual(usePdfLabels(own, own.length)?.slice(0, 6), [null, null, "i", "ii", "iii", "1"]);
  const same = Array.from({ length: 10 }, (_, k) => String(k + 1));
  assert.equal(usePdfLabels(same, 10), null, "just the physical numbers says nothing");
  assert.equal(usePdfLabels(null, 10), null);
  assert.equal(usePdfLabels(own, own.length + 1), null, "wrong length");
  const dup = [...Array.from({ length: 10 }, () => "5"), ...Array.from({ length: 10 }, (_, k) => String(k))];
  assert.equal(usePdfLabels(dup, dup.length), null, "duplicates in the main run");
});

test("override numbering", () => {
  assert.deepEqual(overrideLabels(6, 3, false), [null, null, "1", "2", "3", "4"]);
  assert.deepEqual(overrideLabels(6, 3, true), ["i", "ii", "1", "2", "3", "4"]);
});

const pageLabelsDict = "<< /Nums [ 0 << /P (cover) >> 1 << /S /r >> 4 << /S /D /St 1 >> ] >>";
const fixtureBook = (): FixturePage[] => Array.from({ length: 14 }, (_, k) => ({ lines: [`Page ${k + 1} text`] }));

async function setup() {
  const { app, library, db } = await buildApp(testConfig(), { logger: false, background: false });
  await signIn(app);
  const jobs = new BookJobs(db, (library as unknown as { storage: never }).storage, BOOK_STEPS, { gapMs: 0 });
  const add = async (name: string, data: Buffer) => {
    const id = (await library.addBook(name, data)).book.id;
    jobs.enqueue(id);
    await jobs.idle();
    return id;
  };
  return { app, db, add, library };
}
type Labels = { source: string; pages: number; numbered: number; labels: string[]; override: { first: number; roman: boolean } | null };
const labelsOf = async (app: Awaited<ReturnType<typeof setup>>["app"], id: string) => (await app.inject({ url: `/api/books/${id}/page-labels` })).json() as Labels;

test("labels end to end: from the PDF, detected from the text, none, and a manual correction that survives reprocessing", async () => {
  const { app, add, db, library } = await setup();
  try {
    // 1. A PDF with /PageLabels: cover (prefix only), roman 1-3, arabic from page 5.
    const own = await add("Labelled.pdf", makePdf(fixtureBook(), { labels: pageLabelsDict }));
    const a = await labelsOf(app, own);
    assert.equal(a.source, "pdf");
    assert.deepEqual(a.labels.slice(0, 7), ["cover", "i", "ii", "iii", "1", "2", "3"]);

    // 2. No labels, but printed numbers at the bottom: detected (printed page 1 is PDF page 4).
    const pages: FixturePage[] = Array.from({ length: 30 }, (_, k) => ({ lines: [`Prose on page ${k}`], footer: k < 3 ? undefined : String(k - 2) }));
    const det = await add("Detected.pdf", makePdf(pages));
    const d = await labelsOf(app, det);
    assert.equal(d.source, "detected");
    assert.deepEqual(d.labels.slice(0, 5), ["", "", "", "1", "2"]);
    assert.equal(d.numbered, 27);
    assert.equal((library.getDetail(det) as { pageLabels: { source: string } | null }).pageLabels?.source, "detected");

    // 3. Nothing to go on.
    const none = await add("Plain.pdf", makePdf(fixtureBook()));
    assert.equal((await labelsOf(app, none)).source, "none");

    // 4. The owner's correction wins, is shown as manual, and a re-run of the job doesn't undo it.
    const put = await app.inject({ method: "PUT", url: `/api/books/${det}/page-labels`, payload: { first: 5, roman: true } });
    assert.equal(put.statusCode, 200);
    const m = put.json() as Labels;
    assert.equal(m.source, "manual");
    assert.deepEqual(m.labels.slice(0, 7), ["i", "ii", "iii", "iv", "1", "2", "3"]);
    assert.deepEqual(m.override, { first: 5, roman: true });
    db.prepare("DELETE FROM book_jobs WHERE book_id = ?").run(det);
    const jobs = new BookJobs(db, (library as unknown as { storage: never }).storage, BOOK_STEPS, { gapMs: 0 });
    jobs.enqueue(det);
    await jobs.idle();
    assert.equal((await labelsOf(app, det)).source, "manual");
    assert.equal((await app.inject({ method: "PUT", url: `/api/books/${det}/page-labels`, payload: { first: 0 } })).statusCode, 400);
    assert.equal((await app.inject({ method: "PUT", url: `/api/books/nope/page-labels`, payload: { first: 2 } })).statusCode, 404);

    // 5. Clearing it goes back to what was detected; the stored page numbers never changed.
    assert.equal((await app.inject({ method: "DELETE", url: `/api/books/${det}/page-labels` })).statusCode, 204);
    assert.equal((await labelsOf(app, det)).source, "detected");
  } finally {
    await app.close();
  }
});
