import JSZip from "jszip";
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import { BookJobs } from "../src/jobs.js";
import { BOOK_STEPS } from "../src/jobSteps.js";
import { excerpt } from "../src/search.js";
import { markupText, opfPathOf, resolveURL, sectionLabel, sectionTexts, spineSections, storeSectionText } from "../src/sectionText.js";
import { signIn, testConfig } from "./helpers.js";

const NS = `xmlns="http://www.idpf.org/2007/opf"`;
const xhtml = (body: string, head = "<title>Ignored title</title>") =>
  `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head>${head}</head><body>${body}</body></html>`;

interface Chapter {
  id: string;
  href: string;
  body: string;
  linear?: "no";
}

let counter = 0;
/** An EPUB whose OPF lives in OEBPS/, with a nav document listing each chapter by its id. */
async function makeEpub(chapters: Chapter[], opts: { extraItemrefs?: string; skipFiles?: string[]; title?: string } = {}): Promise<Buffer> {
  const z = new JSZip();
  z.file("mimetype", "application/epub+zip", { compression: "STORE" });
  z.file("META-INF/container.xml", `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  const items = chapters.map((c) => `<item id="${c.id}" href="${c.href}" media-type="application/xhtml+xml"/>`).join("");
  const refs = chapters.map((c) => `<itemref idref="${c.id}"${c.linear ? ` linear="${c.linear}"` : ""}/>`).join("");
  z.file(
    "OEBPS/content.opf",
    `<?xml version="1.0"?><package ${NS} version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${opts.title ?? `Book ${counter++}`}</dc:title></metadata>` +
      `<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>${items}</manifest><spine>${opts.extraItemrefs ?? ""}${refs}</spine></package>`,
  );
  const links = chapters.map((c) => `<li><a href="${c.href}">${c.id.toUpperCase()}</a></li>`).join("");
  z.file("OEBPS/nav.xhtml", xhtml(`<nav epub:type="toc" xmlns:epub="http://www.idpf.org/2007/ops"><ol>${links}</ol></nav>`));
  for (const c of chapters) {
    if (opts.skipFiles?.includes(c.href)) continue;
    z.file(resolveURL(c.href, "OEBPS/content.opf")!, xhtml(c.body), { compression: "DEFLATE" });
  }
  return z.generateAsync({ type: "nodebuffer" });
}

const reader = (buf: Buffer) => async (a: number, b: number) => buf.subarray(a, b + 1);
async function collect(buf: Buffer) {
  const out: { index: number; text: string; href: string | null }[] = [];
  for await (const s of sectionTexts(reader(buf), buf.length)) out.push({ index: s.index, text: s.text, href: s.sections[s.index]!.href });
  return out;
}

test("section text: indices follow foliate's book.sections (linear=no kept, unknown idrefs dropped)", async () => {
  const buf = await makeEpub(
    [
      { id: "cover", href: "cover.xhtml", body: "<p>Cover page</p>" },
      { id: "notes", href: "Text/notes.xhtml", body: "<p>Endnotes aside</p>", linear: "no" },
      { id: "ch1", href: "Text/Chapter%201.xhtml", body: "<p>First chapter</p>" },
      { id: "ch2", href: "../OEBPS/Text/ch2.xhtml?x=1", body: "<p>Second chapter</p>" },
    ],
    // An itemref pointing at nothing is skipped by foliate, so it must not take an index.
    { extraItemrefs: `<itemref idref="ghost"/>` },
  );
  const got = await collect(buf);
  assert.deepEqual(
    got.map((s) => [s.index, s.href, s.text]),
    [
      [0, "OEBPS/cover.xhtml", "Cover page"],
      [1, "OEBPS/Text/notes.xhtml", "Endnotes aside"],
      [2, "OEBPS/Text/Chapter 1.xhtml", "First chapter"],
      [3, "OEBPS/Text/ch2.xhtml", "Second chapter"],
    ],
  );

  // The same parsing on its own: the first OPF rootfile wins, duplicate manifest ids keep the first.
  assert.equal(
    opfPathOf(`<container><rootfiles><rootfile full-path="x.pdf" media-type="application/pdf"/><rootfile full-path="a/b.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`),
    "a/b.opf",
  );
  const s = spineSections(
    "a/b.opf",
    `<package ${NS}><manifest><item id="x" href="one.xhtml" media-type="application/xhtml+xml"/><item id="x" href="two.xhtml" media-type="application/xhtml+xml"/><item id="i" href="p&amp;q.svg" media-type="image/svg+xml"/></manifest><spine><itemref idref="x"/><itemref idref="i"/></spine></package>`,
  );
  assert.deepEqual(s, [
    { href: "a/one.xhtml", mediaType: "application/xhtml+xml" },
    { href: "a/p&q.svg", mediaType: "image/svg+xml" },
  ]);
});

test("section text: markup is stripped the way the in-book search reads it, without executing anything", () => {
  const doc = xhtml(
    `<h1>Caf&eacute; &amp; Bar</h1><p>It was <i>in</i>visible&#x2014;to&#8212;all</p>` +
      `<script>document.write("<p>evil</p>")</script><style>p { color: red }</style><!-- a <p>comment</p> -->` +
      `<p title="a > b" data-x='1>2'>hy&shy;phen&#8203;ated</p><svg:svg xmlns:svg="http://www.w3.org/2000/svg"><svg:style>x{}</svg:style><svg:text>Label</svg:text></svg:svg>` +
      `<p><![CDATA[raw <text>]]> 3 < 4 &unknown; &#0;end</p>`,
    "<title>Head title</title><style>body{}</style>",
  );
  assert.equal(markupText(doc), "Café & Bar It was invisible—to—all hyphenated Label raw <text> 3 < 4 &unknown; end");
  // No <body>: everything outside head, script and style.
  assert.equal(markupText("<html><head><title>T</title></head><p>Loose</p><p>text</p></html>"), "Loose text");
  assert.equal(markupText("plain"), "plain");
  // Unterminated script swallows the rest, like a browser; a stray quote in a tag doesn't.
  assert.equal(markupText("<body><p>keep</p><script>if (a < b) { lost"), "keep");
  assert.equal(markupText(`<body><p class=it's>kept</p></body>`), "kept");

  // Hostile input stays linear: many unclosed scripts, comments and quotes.
  const t0 = Date.now();
  markupText("<body>" + "<script>".repeat(100_000));
  markupText("<body>" + "<!--".repeat(100_000));
  markupText("<body>" + `<p title="`.repeat(100_000));
  markupText("<body>" + "<".repeat(500_000) + "&amp;".repeat(100_000));
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
});

test("section text: labels come from the TOC, else the chapter before, else Section N", () => {
  const toc = [
    { title: "Opening", level: 0, href: "OEBPS/a.xhtml" },
    { title: "Opening, part 2", level: 1, href: "OEBPS/a.xhtml#p2" },
    { title: "Later", level: 0, href: "OEBPS/c.xhtml#top" },
  ];
  const hrefs = ["OEBPS/front.xhtml", "OEBPS/a.xhtml", "OEBPS/b.xhtml", "OEBPS/c.xhtml"];
  assert.equal(sectionLabel(toc, hrefs, 0), "Section 1");
  assert.equal(sectionLabel(toc, hrefs, 1), "Opening");
  assert.equal(sectionLabel(toc, hrefs, 2), "Opening, part 2");
  assert.equal(sectionLabel(toc, hrefs, 3), "Later");
  assert.equal(sectionLabel([], [], 7), "Section 8");
});

test("section text: excerpts are found without snippet(), with snippet() as the fallback", () => {
  const text = "word ".repeat(40) + "the Lazy  dog sleeps " + "more ".repeat(40);
  const ex = excerpt(text, "lazy do")!;
  assert.equal(ex.match, "Lazy  dog");
  assert.ok(ex.pre.startsWith("…") && ex.pre.endsWith("the "), ex.pre);
  assert.ok(ex.post.startsWith(" sleeps") && ex.post.endsWith("…"), ex.post);
  assert.equal(excerpt("not here at all", "zebra"), null);
  assert.equal(excerpt("un café noir", "cafe"), null, "accents differ: the route falls back to snippet()");
  assert.equal(excerpt("A photosynthesis note", "photo")!.match, "photosynthesis");
});

async function setup() {
  const built = await buildApp(testConfig(), { logger: false, background: false });
  await signIn(built.app);
  const jobs = new BookJobs(built.db, built.storage, BOOK_STEPS, { gapMs: 0 });
  return { ...built, jobs };
}
type Hit = { page: number; pre: string; match: string; post: string; chapter?: string };
type Res = { state: string; hits: Hit[] };

const chapters: Chapter[] = [
  { id: "intro", href: "intro.xhtml", body: "<p>The quick brown fox jumps over the lazy dog.</p>" },
  { id: "notes", href: "notes.xhtml", body: "<p>A note about photosynthesis.</p>", linear: "no" },
  { id: "two", href: "two.xhtml", body: "<p>Photosynthesis turns light into sugar in the leaf.</p><p>The lazy afternoon.</p>" },
  { id: "three", href: "three.xhtml", body: "<p>A river crossing puzzle: a fox, a hen and some grain.</p>" },
];

test("section text: the job step fills it, and the search route returns sections in book order", async () => {
  const { app, library, db, jobs } = await setup();
  try {
    const buf = await makeEpub(chapters);
    const id = (await library.addBook("Novel.epub", buf)).book.id;
    const find = async (q: string) => (await app.inject({ url: `/api/books/${id}/search?q=${encodeURIComponent(q)}` })).json() as Res;
    assert.deepEqual(await find("fox"), { state: "pending", hits: [] }, "not indexed yet: the reader searches in the browser");

    jobs.enqueue(id);
    await jobs.idle();
    assert.equal((db.prepare("SELECT result FROM book_jobs WHERE book_id = ? AND step = 'epub-text'").get(id) as { result: string }).result, "done: 4 of 4 sections");

    const fox = await find("fox");
    assert.equal(fox.state, "ready");
    assert.deepEqual(fox.hits.map((h) => h.page), [0, 3], "section indices, in book order");
    assert.equal(fox.hits[0]!.match.toLowerCase(), "fox");
    assert.ok(fox.hits[0]!.pre.includes("quick brown"), fox.hits[0]!.pre);
    assert.equal(fox.hits[0]!.chapter, "INTRO");
    assert.equal(fox.hits[1]!.chapter, "THREE");
    // The linear="no" section counts and is searchable.
    assert.deepEqual((await find("photosynth")).hits.map((h) => h.page), [1, 2]);
    // A phrase narrows to the sections that have it; the words apart don't count.
    assert.deepEqual((await find("lazy dog")).hits.map((h) => h.page), [0]);
    assert.deepEqual((await find("lazy afternoon")).hits.map((h) => h.page), [2]);
    assert.deepEqual((await find("sugar leaf")).hits.map((h) => h.page), []);
    // The title in <head> isn't book text.
    assert.equal((await find("ignored")).hits.length, 0);
    assert.equal((await find("")).hits.length, 0);

    // Running again replaces the rows instead of doubling them.
    assert.deepEqual(await storeSectionText(db, id, reader(buf), buf.length), { sections: 4, withText: 4 });
    assert.deepEqual((await find("fox")).hits.map((h) => h.page), [0, 3]);
  } finally {
    await app.close();
  }
});

test("section text: library search shows EPUB hits with their chapter and where to open", async () => {
  const { app, library, jobs } = await setup();
  try {
    const id = (await library.addBook("Puzzles.epub", await makeEpub(chapters, { title: "Puzzles" }))).book.id;
    jobs.enqueue(id);
    await jobs.idle();
    const res = (await app.inject({ url: "/api/search?q=river%20crossing" })).json() as { text: (Hit & { at?: string; book: { id: string; title: string } })[] };
    assert.equal(res.text.length, 1);
    const h = res.text[0]!;
    assert.equal(h.book.id, id);
    assert.equal(h.book.title, "Puzzles");
    assert.equal(h.page, 3);
    assert.equal(h.chapter, "THREE");
    assert.equal(h.at, "OEBPS/three.xhtml", "foliate opens a book at a section path");
  } finally {
    await app.close();
  }
});

test("section text: malformed EPUBs are skipped without stopping the job, and the reader keeps searching locally", async () => {
  const { app, library, db, jobs } = await setup();
  try {
    const good = (await library.addBook("Good.epub", await makeEpub(chapters))).book.id;
    const bad: Record<string, string> = {};
    // A chapter missing from the archive is fine (foliate can't load it either): it just has no text.
    bad.missingChapter = (await library.addBook("Gap.epub", await makeEpub(chapters, { skipFiles: ["two.xhtml"] }))).book.id;
    // No OPF where container.xml points.
    const noOpf = new JSZip();
    noOpf.file("mimetype", "application/epub+zip", { compression: "STORE" });
    noOpf.file("META-INF/container.xml", `<container><rootfiles><rootfile full-path="nope.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
    noOpf.file("filler.txt", `no opf ${counter++}`);
    bad.noOpf = (await library.addBook("NoOpf.epub", await noOpf.generateAsync({ type: "nodebuffer" }))).book.id;
    // A truncated archive: the zip directory is gone.
    const whole = await makeEpub(chapters);
    bad.truncated = (await library.addBook("Cut.epub", whole.subarray(0, whole.length - 200))).book.id;
    // A chapter whose deflated data was overwritten: it no longer inflates to its declared size.
    const broken = await makeEpub([{ id: "x", href: "x.xhtml", body: "<p>" + "word ".repeat(5000) + "</p>" }]);
    const at = broken.indexOf("OEBPS/x.xhtml") + 40;
    broken.fill(0xff, at, at + 200);
    bad.corrupt = (await library.addBook("Broken.epub", broken)).book.id;

    for (const id of [...Object.values(bad), good]) jobs.enqueue(id);
    await jobs.idle();

    const result = (id: string) => (db.prepare("SELECT result FROM book_jobs WHERE book_id = ? AND step = 'epub-text'").get(id) as { result: string } | undefined)?.result;
    const state = async (id: string) => ((await app.inject({ url: `/api/books/${id}/search?q=fox` })).json() as Res).state;
    assert.equal(result(good), "done: 4 of 4 sections");
    assert.equal(await state(good), "ready");
    assert.equal(result(bad.missingChapter!), "done: 3 of 4 sections");
    for (const k of ["noOpf", "truncated", "corrupt"]) {
      assert.match(result(bad[k]!) ?? "", /^skipped: /, k);
      assert.equal(await state(bad[k]!), "pending", `${k}: no status, so the reader searches in the browser`);
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM page_text WHERE book_id = ?").get(bad[k]!) as { n: number }).n, 0);
    }
  } finally {
    await app.close();
  }
});

test("section text: existing EPUBs are queued once by the job at startup", async () => {
  const { app, library, db, storage } = await setup();
  try {
    const id = (await library.addBook("Old.epub", await makeEpub(chapters))).book.id;
    // As if every earlier step had already run before this one existed.
    for (const s of BOOK_STEPS.filter((s) => s.name !== "epub-text")) {
      db.prepare("INSERT INTO book_jobs (book_id, step, version, result) VALUES (?, ?, ?, 'skipped')").run(id, s.name, s.version);
    }
    const jobs = new BookJobs(db, storage, BOOK_STEPS, { gapMs: 0 });
    assert.equal(jobs.resume(), 1);
    await jobs.idle();
    assert.equal(jobs.resume(), 0, "done once, not queued again");
    assert.equal(((await app.inject({ url: `/api/books/${id}/search?q=grain` })).json() as Res).hits[0]!.page, 3);
    // Deleting the book removes its text.
    await library.deleteBook(id);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM page_text WHERE book_id = ?").get(id) as { n: number }).n, 0);
  } finally {
    await app.close();
  }
});
