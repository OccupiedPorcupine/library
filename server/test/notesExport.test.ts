import { test } from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { buildApp } from "../src/app.js";
import type { Db } from "../src/db.js";
import {
  attachment,
  cfiSpineIndex,
  collectNotes,
  escapeMarkdown,
  obsidianTag,
  readerLink,
  safeFileName,
  splitAuthors,
  toJson,
  toMarkdown,
  uniqueFileNames,
  yamlString,
  type BookNotes,
  type ExportNote,
} from "../src/notesExport.js";
import { epub, signIn, testConfig } from "./helpers.js";

const note = (over: Partial<ExportNote>): ExportNote => ({
  id: "n1",
  kind: "highlight",
  locator: "epubcfi(/6/4!/4/2,/1:0,/1:5)",
  page: null,
  pageLabel: null,
  rects: [],
  text: "Hello",
  note: null,
  color: "yellow",
  label: null,
  chapter: null,
  fraction: 0.25,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  link: null,
  ...over,
});

const bookNotes = (notes: ExportNote[], over: Partial<BookNotes["book"]> = {}): BookNotes => ({
  book: {
    id: "book-1",
    title: "A Book",
    author: "Ann Author",
    authors: ["Ann Author"],
    subtitle: null,
    series: null,
    seriesIndex: null,
    format: "epub",
    tags: [],
    isbn10: null,
    isbn13: null,
    fileHash: "abc",
    fileName: "a.epub",
    addedAt: "2026-01-01T00:00:00.000Z",
    link: null,
    ...over,
  },
  notes,
});

/** The frontmatter block's lines. */
const frontmatter = (md: string) => md.split("\n---\n")[0]!.replace(/^---\n/, "").split("\n");

test("YAML strings are double-quoted with quotes, newlines, colons and line separators escaped", () => {
  assert.equal(yamlString('Say "hi": now'), '"Say \\"hi\\": now"');
  assert.equal(yamlString("two\nlines\ttab"), '"two\\nlines\\ttab"');
  assert.equal(yamlString("a b\u0085c﻿"), '"a\\u2028b\\u0085c\\ufeff"');
  assert.equal(yamlString("#not a comment"), '"#not a comment"');
  assert.equal(yamlString("bad \ud800 half"), '"bad � half"', "a lone surrogate can't be written");
  // Without the YAML-only escapes, the scalar is also valid JSON, so it reads back exactly.
  assert.equal(JSON.parse(yamlString('x: "y" \\ z\n')), 'x: "y" \\ z\n');
});

test("Markdown escaping keeps book text literal", () => {
  assert.equal(escapeMarkdown("*bold* _it_ `code` [[link]] #tag <b> a|b ==mark== $x$ %%c%% ^id &amp;"), "\\*bold\\* \\_it\\_ \\`code\\` \\[\\[link\\]\\] \\#tag \\<b\\> a\\|b \\=\\=mark\\=\\= \\$x\\$ \\%\\%c\\%\\% \\^id \\&amp;");
  assert.equal(escapeMarkdown("- not a list\n+ nor this\n1. nor this\n2) nor this"), "\\- not a list\n\\+ nor this\n1\\. nor this\n2\\) nor this");
  assert.equal(escapeMarkdown("Mr. Smith - a well-known man, 1984. Fine."), "Mr. Smith - a well-known man, 1984. Fine.", "ordinary punctuation stays readable");
});

test("one book as Markdown: frontmatter, quotes with newlines and special characters, notes, colour, place and links", () => {
  const md = toMarkdown(
    bookNotes(
      [
        note({ id: "a", text: "First line *star*\n\n# Not a heading\n> not a quote", note: "My **own** note\nsecond line", color: "green", chapter: "Chapter 1: Start", link: "https://lib.example/#read=book-1&at=x" }),
        note({ id: "b", text: "Second", chapter: "Chapter 1: Start", fraction: 0.3 }),
        note({ id: "c", text: "Third", chapter: null, fraction: 0.5, color: "purple" }),
        note({ id: "d", kind: "bookmark", text: null, color: null, chapter: "Chapter [2]", fraction: 0.6, link: "https://lib.example/#read=book-1&at=y" }),
      ],
      { title: 'He said "go": now\nplease', author: "Ann Author, Bob Writer", authors: ["Ann Author", "Bob Writer"], tags: ["science fiction", "1984", "to-read!"] },
    ),
    "2026-12-23T10:00:00.000Z",
  );
  const fm = frontmatter(md);
  assert.ok(fm.includes('title: "He said \\"go\\": now\\nplease"'));
  assert.ok(fm.includes('author: "Ann Author, Bob Writer"'));
  assert.deepEqual(fm.slice(fm.indexOf("authors:") + 1, fm.indexOf("authors:") + 3), ['  - "Ann Author"', '  - "Bob Writer"']);
  assert.ok(fm.includes('format: "epub"'));
  assert.deepEqual(fm.slice(fm.indexOf("tags:") + 1, fm.indexOf("tags:") + 3), ['  - "science-fiction"', '  - "to-read"'], "tags made Obsidian-safe; all-digit ones dropped");
  assert.ok(fm.includes('exported: "2026-12-23T10:00:00.000Z"'));
  assert.ok(fm.includes("highlights: 3") && fm.includes("bookmarks: 1"));
  assert.ok(fm.includes('library_id: "book-1"'));

  assert.match(md, /^# He said "go": now please$/m, "the title heading is one line");
  assert.match(md, /^\*by Ann Author, Bob Writer\*$/m);
  assert.ok(md.includes("### Chapter 1: Start\n\n> First line \\*star\\*\n>\n> \\# Not a heading\n> \\> not a quote\n\nMy **own** note\nsecond line\n\n*Green · 25%* · [Open in Library](https://lib.example/#read=book-1&at=x)"));
  assert.equal(md.match(/### Chapter 1: Start/g)?.length, 1, "one heading per chapter");
  assert.ok(md.includes("### Other highlights\n\n> Third\n\n*Purple · 50%*"), "a highlight without a chapter goes under its own heading, without a link when there's no base URL");
  assert.ok(md.includes("## Bookmarks\n\n- Chapter \\[2\\] · 60% · [Open in Library](https://lib.example/#read=book-1&at=y)"));
});

test("Markdown: no chapter headings when no highlight has a chapter; PDF pages use printed labels; empty book", () => {
  const md = toMarkdown(
    bookNotes([note({ locator: "page:12", page: 12, pageLabel: "x" }), note({ id: "z", locator: "page:30", page: 30, fraction: 0.6 })], { format: "pdf" }),
    "2026-12-23T10:00:00.000Z",
  );
  assert.doesNotMatch(md, /^### /m);
  assert.match(md, /\*Yellow · p\. x\*/);
  assert.match(md, /\*Yellow · p\. 30\*/, "the page in the file when it has no printed number");
  const empty = toMarkdown(bookNotes([], { author: null, authors: [] }), "2026-12-23T10:00:00.000Z");
  assert.match(empty, /No highlights or bookmarks yet/);
  assert.ok(frontmatter(empty).includes("tags: []"));
  assert.ok(!frontmatter(empty).some((l) => l.startsWith("author")));
});

test("helpers: authors, CFI spine index, reader links, tags", () => {
  assert.deepEqual(splitAuthors("Ann Author, Bob Writer"), ["Ann Author", "Bob Writer"]);
  assert.deepEqual(splitAuthors("Tolkien, J. R. R."), ["Tolkien, J. R. R."]);
  assert.deepEqual(splitAuthors("Terry Pratchett & Neil Gaiman"), ["Terry Pratchett", "Neil Gaiman"]);
  assert.deepEqual(splitAuthors(null), []);
  assert.equal(cfiSpineIndex("epubcfi(/6/4!/4/2)"), 1);
  assert.equal(cfiSpineIndex("epubcfi(/6/14[ch5]!/4)"), 6);
  assert.equal(cfiSpineIndex("page:3"), null);
  assert.equal(readerLink("https://lib.example", "b1", "page:7"), "https://lib.example/#read=b1&at=7");
  const link = readerLink("https://lib.example", "b1", "epubcfi(/6/4!/4/2,/1:0,/1:5)")!;
  assert.doesNotMatch(link, /[()\s]/, "nothing that would end a Markdown link");
  assert.equal(new URLSearchParams(link.split("#")[1]).get("at"), "epubcfi(/6/4!/4/2,/1:0,/1:5)", "the app reads the CFI back unchanged");
  assert.equal(readerLink(null, "b1", "page:7"), null);
  assert.equal(obsidianTag("  "), null);
  assert.equal(obsidianTag("Sci Fi/Space"), "Sci-Fi/Space");
});

test("file names are safe and unique", () => {
  assert.equal(safeFileName("../../etc/passwd"), "etc passwd");
  assert.equal(safeFileName('What? A "Title": Part 1/2 #3 [x] ^y'), "What A Title Part 1 2 3 x y");
  assert.equal(safeFileName("CON"), "_CON");
  assert.equal(safeFileName("nul.txt"), "_nul.txt");
  assert.equal(safeFileName("...hidden. "), "hidden");
  assert.equal(safeFileName("tab\there\u0000nul"), "tab here nul");
  assert.equal(safeFileName("   "), "Untitled");
  const long = safeFileName("界".repeat(100));
  assert.ok(Buffer.byteLength(long) <= 120 && /^界+$/.test(long), "cut on a character, by bytes");
  assert.equal(safeFileName("Café"), "Café", "NFC, so the name matches on every system");

  const names = uniqueFileNames([
    { id: "bbbbbbbb-2", title: "dune", addedAt: "2026-02-01" },
    { id: "aaaaaaaa-1", title: "Dune", addedAt: "2026-01-01" },
    { id: "cccccccc-3", title: "Other", addedAt: "2026-03-01" },
  ]);
  assert.equal(names.get("aaaaaaaa-1"), "Dune.md", "the older book keeps the plain name");
  assert.equal(names.get("bbbbbbbb-2"), "dune (bbbbbbbb).md", "names are compared without case");
  assert.equal(names.get("cccccccc-3"), "Other.md");
  assert.equal(uniqueFileNames([{ id: "x1234567", title: "Notes" }], new Set(["notes.md"])).get("x1234567"), "Notes (x1234567).md", "a taken name isn't used");

  assert.equal(attachment("Café (1).md"), `attachment; filename="Caf_ (1).md"; filename*=UTF-8''Caf%C3%A9%20%281%29.md`);
});

// ---------- with a database ----------

async function withLibrary(cfg = testConfig()) {
  const { app, library, db } = await buildApp(cfg, { logger: false, background: false });
  await signIn(app);
  let n = 0;
  // A different author each time, so two books with one title are two files (not a duplicate upload).
  const add = async (title: string) => (await library.addBook(`${title}.epub`, await epub(title, `Some One ${++n}`))).book.id;
  return { app, db, add, cfg };
}

async function annotate(app: Awaited<ReturnType<typeof withLibrary>>["app"], bookId: string, payload: Record<string, unknown>) {
  const res = await app.inject({ method: "POST", url: `/api/books/${bookId}/annotations`, payload });
  assert.equal(res.statusCode, 201, res.body);
  return res.json() as { id: string };
}

function makePdf(db: Db, id: string) {
  db.prepare("UPDATE books SET format = 'pdf', page_count = 20, toc = ? WHERE id = ?").run(
    JSON.stringify([
      { title: "Preface", level: 0, page: 2 },
      { title: "Part One", level: 0, page: 5 },
    ]),
    id,
  );
  db.prepare("INSERT INTO page_label_status (book_id, source, pages, numbered) VALUES (?, 'pdf', 20, 16)").run(id);
  for (let p = 5; p <= 20; p++) db.prepare("INSERT INTO page_labels (book_id, page, label) VALUES (?, ?, ?)").run(id, p, String(p - 4));
}

test("collectNotes: chapters from the stored label, the EPUB's sections or the PDF outline; printed pages; deleted notes left out", async () => {
  const { app, db, add } = await withLibrary();
  try {
    const ep = await add("Sections");
    db.prepare("UPDATE books SET toc = ? WHERE id = ?").run(JSON.stringify([{ title: "Opening", level: 0, href: "text/ch1.xhtml" }, { title: "Middle", level: 0, href: "text/ch2.xhtml#top" }]), ep);
    db.prepare("INSERT INTO page_text_status (book_id, pages, with_text, sections) VALUES (?, 3, 3, ?)").run(ep, JSON.stringify(["text/cover.xhtml", "text/ch1.xhtml", "text/ch2.xhtml"]));
    await annotate(app, ep, { kind: "highlight", locator: "epubcfi(/6/4!/4/2,/1:0,/1:5)", text: "in ch1", fraction: 0.3 });
    await annotate(app, ep, { kind: "highlight", locator: "epubcfi(/6/6!/4/2,/1:0,/1:5)", text: "labelled", label: "Stored label", fraction: 0.6 });
    await annotate(app, ep, { kind: "highlight", locator: "epubcfi(/6/2!/4/2,/1:0,/1:5)", text: "cover", fraction: 0.01 });
    const gone = await annotate(app, ep, { kind: "highlight", locator: "epubcfi(/6/6!/4/4)", text: "deleted", fraction: 0.7 });
    await app.inject({ method: "DELETE", url: `/api/annotations/${gone.id}` });

    const pdf = await add("Paged");
    makePdf(db, pdf);
    await annotate(app, pdf, { kind: "highlight", locator: "page:3", page: 3, text: "preface", fraction: 0.1 });
    await annotate(app, pdf, { kind: "highlight", locator: "page:9", page: 9, text: "part one", fraction: 0.4 });
    await annotate(app, pdf, { kind: "bookmark", locator: "page:1", page: 1, fraction: 0 });

    await add("No notes");

    const all = collectNotes(db, { base: "https://lib.example" });
    assert.deepEqual(all.map((b) => b.book.title), ["Paged", "Sections"], "only books with notes, by title");
    const [p, e] = all as [BookNotes, BookNotes];
    assert.deepEqual(e.notes.map((n) => [n.text, n.chapter]), [["cover", null], ["in ch1", "Opening"], ["labelled", "Stored label"]]);
    assert.deepEqual(p.notes.map((n) => [n.kind, n.chapter, n.pageLabel]), [["bookmark", null, null], ["highlight", "Preface", null], ["highlight", "Part One", "5"]]);
    assert.equal(p.notes[2]!.link, `https://lib.example/#read=${pdf}&at=9`);
    assert.equal(p.book.link, `https://lib.example/#book=${pdf}`);

    const one = collectNotes(db, { bookId: (await add("Empty")) as string, base: null });
    assert.equal(one.length, 1);
    assert.deepEqual(one[0]!.notes, []);
    assert.throws(() => collectNotes(db, { bookId: "missing", base: null }), /Book not found/);

    // JSON keeps everything needed to import again.
    const json = toJson(all, "2026-12-23T00:00:00.000Z");
    assert.equal(json.format, "library-notes");
    assert.equal(json.version, 1);
    const keys = Object.keys(json.books[1]!.notes[0]!).sort();
    for (const k of ["id", "kind", "locator", "page", "rects", "text", "note", "color", "label", "chapter", "fraction", "createdAt", "updatedAt", "link"]) assert.ok(keys.includes(k), k);
    assert.ok(json.books[0]!.book.fileHash);
    assert.ok(!JSON.stringify(json).includes("deleted"), "no tombstones");
  } finally {
    await app.close();
  }
});

test("export route: needs a session; one book as .md or .json; all books as a zip of unique .md files or one .json", async () => {
  const cfg = testConfig();
  const { app: bare } = await buildApp(cfg, { logger: false, background: false });
  try {
    assert.equal((await bare.inject({ url: "/api/notes/export" })).statusCode, 401, "no session, no notes");
  } finally {
    await bare.close();
  }

  const { app, add } = await withLibrary();
  try {
    const a = await add("Dune");
    const b = await add("Dune");
    await annotate(app, a, { kind: "highlight", locator: "epubcfi(/6/4!/4/2)", text: "Fear is the mind-killer.", note: "Litany", color: "pink", fraction: 0.2 });
    await annotate(app, b, { kind: "highlight", locator: "epubcfi(/6/8!/4/2)", text: "Second copy", fraction: 0.5 });

    const md = await app.inject({ url: `/api/notes/export?format=md&book=${a}`, headers: { host: "books.test:8081" } });
    assert.equal(md.statusCode, 200);
    assert.match(String(md.headers["content-type"]), /^text\/markdown; charset=utf-8/);
    assert.equal(md.headers["content-disposition"], `attachment; filename="Dune.md"; filename*=UTF-8''Dune.md`);
    assert.equal(md.headers["cache-control"], "no-store");
    assert.match(md.body, /^> Fear is the mind-killer\.$/m);
    assert.match(md.body, /^Litany$/m);
    assert.ok(md.body.includes(`[Open in Library](http://books.test:8081/#read=${a}&at=epubcfi%28%2F6%2F4%21%2F4%2F2%29)`), "links use the request's origin without PUBLIC_URL");

    const json = await app.inject({ url: `/api/notes/export?format=json&book=${a}` });
    assert.match(String(json.headers["content-type"]), /^application\/json/);
    const body = json.json();
    assert.equal(body.books.length, 1);
    assert.equal(body.books[0].notes[0].color, "pink");

    const zipRes = await app.inject({ url: "/api/notes/export?format=md" });
    assert.equal(zipRes.headers["content-type"], "application/zip");
    assert.match(String(zipRes.headers["content-disposition"]), /library-notes-\d{4}-\d{2}-\d{2}\.zip/);
    const zip = await JSZip.loadAsync(zipRes.rawPayload);
    const files = Object.keys(zip.files).sort();
    assert.equal(files.length, 2);
    assert.match(files[0]!, /^Dune \([\w-]{8}\)\.md$/);
    assert.equal(files[1], "Dune.md");
    const texts = await Promise.all(files.map((f) => zip.file(f)!.async("string")));
    assert.ok(texts.some((t) => t.includes("Fear is the mind-killer")) && texts.some((t) => t.includes("Second copy")));

    const allJson = (await app.inject({ url: "/api/notes/export?format=json" })).json();
    assert.equal(allJson.books.length, 2);

    assert.equal((await app.inject({ url: "/api/notes/export?format=pdf" })).statusCode, 400);
    assert.equal((await app.inject({ url: "/api/notes/export?book=nope" })).statusCode, 404);
  } finally {
    await app.close();
  }

  const withUrl = testConfig();
  withUrl.publicUrl = "https://library.example.com";
  const { app: app2, add: add2 } = await withLibrary(withUrl);
  try {
    const id = await add2("Linked");
    await annotate(app2, id, { kind: "highlight", locator: "page:4", page: 4, text: "x", fraction: 0.1 });
    const md = await app2.inject({ url: `/api/notes/export?book=${id}` });
    assert.ok(md.body.includes(`[Open in Library](https://library.example.com/#read=${id}&at=4)`), "PUBLIC_URL wins");
  } finally {
    await app2.close();
  }
});
