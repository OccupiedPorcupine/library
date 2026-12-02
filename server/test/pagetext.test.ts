import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import { BookJobs } from "../src/jobs.js";
import { BOOK_STEPS } from "../src/jobSteps.js";
import { storePageText } from "../src/pageText.js";
import { makePdf } from "./pdfFixtures.js";
import { signIn, testConfig } from "./helpers.js";

const book = makePdf([
  { lines: ["Chapter one", "The quick brown fox jumps over the lazy dog."] },
  { lines: ["Chapter two", "Photosynthesis turns light into sugar in the leaf."] },
  { lines: ["Appendix", "A fox, a hen and a river crossing puzzle with sugar."] },
  {}, // a plate with no text
]);

async function setup() {
  const { app, library, db } = await buildApp(testConfig(), { logger: false, background: false });
  await signIn(app);
  const id = (await library.addBook("Textbook.pdf", book)).book.id;
  return { app, library, db, id };
}
type Res = { state: string; hits: { page: number; pre: string; match: string; post: string }[] };
const find = async (app: Awaited<ReturnType<typeof setup>>["app"], id: string, q: string) => (await app.inject({ url: `/api/books/${id}/search?q=${encodeURIComponent(q)}` })).json() as Res;

test("page text: pending until extracted, then ranked pages with the match marked", async () => {
  const { app, db, id } = await setup();
  try {
    assert.deepEqual(await find(app, id, "fox"), { state: "pending", hits: [] }, "not extracted yet: the reader searches in the browser");
    const r = await storePageText(db, id, book);
    assert.deepEqual(r, { pages: 4, withText: 3 });

    const fox = await find(app, id, "fox");
    assert.equal(fox.state, "ready");
    assert.deepEqual(fox.hits.map((h) => h.page).sort(), [1, 3]);
    const h = fox.hits.find((x) => x.page === 1)!;
    assert.equal(h.match.toLowerCase(), "fox");
    assert.ok(h.pre.includes("quick brown"), h.pre);
    assert.ok(h.post.includes("jumps over"), h.post);

    // Every word must be on the page; the last may be a prefix; case and accents don't matter.
    assert.deepEqual((await find(app, id, "FOX sugar")).hits.map((x) => x.page), [3]);
    // A phrase finds the pages with the words together; with none, the pages that have all the words.
    assert.deepEqual((await find(app, id, "lazy dog")).hits.map((x) => x.page), [1]);
    assert.deepEqual((await find(app, id, "sugar leaf")).hits.map((x) => x.page), [2], "the words are on page 2, not together in that order");
    assert.deepEqual((await find(app, id, "leaf sugar")).hits.map((x) => x.page), [2]);
    assert.deepEqual((await find(app, id, "photosyn")).hits.map((x) => x.page), [2]);
    assert.equal((await find(app, id, "zebra")).hits.length, 0);
    assert.equal((await find(app, id, '" * ')).hits.length, 0, "punctuation only matches nothing");
    assert.equal((await find(app, id, "")).hits.length, 0);
    assert.equal((await app.inject({ url: "/api/books/nope/search?q=fox" })).statusCode, 404);

    // Running again replaces the rows instead of doubling them.
    await storePageText(db, id, book);
    assert.equal((await find(app, id, "fox")).hits.length, 2);
  } finally {
    await app.close();
  }
});

test("page text: a PDF with no text layer says so, and deleting a book removes its text", async () => {
  const { app, library, db, id } = await setup();
  try {
    const scan = (await library.addBook("Scan.pdf", makePdf([{}, {}]))).book.id;
    await storePageText(db, scan, makePdf([{}, {}]));
    assert.deepEqual(await find(app, scan, "anything"), { state: "none", hits: [] });

    await storePageText(db, id, book);
    assert.equal((await find(app, id, "fox")).hits.length, 2);
    await library.deleteBook(id);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM page_text WHERE book_id = ?").get(id) as { n: number }).n, 0);
  } finally {
    await app.close();
  }
});

test("page text: the job step fills it, and library search finds phrases inside books", async () => {
  const { app, library, db, id } = await setup();
  try {
    const epubLike = (await library.addBook("Notes.txt", Buffer.from("not a pdf, so the step skips it"))).book.id;
    const jobs = new BookJobs(db, (library as unknown as { storage: never }).storage, BOOK_STEPS, { gapMs: 0 });
    jobs.enqueue(id);
    jobs.enqueue(epubLike);
    await jobs.idle();
    assert.equal((await find(app, id, "sugar")).state, "ready");
    assert.equal(db.prepare("SELECT result FROM book_jobs WHERE book_id = ? AND step = 'page-text'").get(epubLike), undefined);

    const res = (await app.inject({ url: "/api/search?q=river%20crossing" })).json() as { books: unknown[]; text: { page: number; match: string; book: { id: string; title: string } }[] };
    assert.deepEqual(res.text.map((t) => [t.book.id, t.page]), [[id, 3]]);
    assert.equal(res.text[0]!.book.title, "Textbook");
    assert.equal((await app.inject({ url: "/api/search?q=z" })).json<{ text: unknown[] }>().text.length, 0, "one letter doesn't search the text");
  } finally {
    await app.close();
  }
});
