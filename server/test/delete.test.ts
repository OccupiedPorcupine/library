import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import { openDb, type BookRow } from "../src/db.js";
import { BookJobs, type JobStep } from "../src/jobs.js";
import { Library } from "../src/library.js";
import { LocalStorage } from "../src/storage/local.js";
import { epub, signIn, testConfig } from "./helpers.js";

type App = Awaited<ReturnType<typeof buildApp>>;

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

async function start() {
  const config = testConfig();
  const b = await buildApp(config, { logger: false, background: false });
  await b.app.ready();
  await signIn(b.app);
  return { ...b, root: config.storage.localPath, config };
}

const titles = (b: App) => (b.db.prepare("SELECT title FROM books ORDER BY title").all() as { title: string }[]).map((r) => r.title);
const row = (b: App, id: string) => b.db.prepare("SELECT * FROM books WHERE id = ?").get(id) as BookRow | undefined;

/** Every row in any table (FTS indexes included) that names this book, except the deleted-books list. */
function leftovers(db: App["db"], id: string): string[] {
  const out: string[] = [];
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'deleted_books'").all() as { name: string }[];
  for (const { name } of tables) {
    const cols = (db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[]).map((c) => c.name);
    const col = cols.includes("book_id") ? "book_id" : name === "books" ? "id" : null;
    if (!col) continue;
    const n = (db.prepare(`SELECT count(*) AS n FROM "${name}" WHERE ${col} = ?`).get(id) as { n: number }).n;
    if (n) out.push(`${name}: ${n}`);
  }
  const s = db.prepare("SELECT name FROM shelf_suggestions WHERE instr(book_ids, ?) > 0").all(id) as { name: string }[];
  for (const x of s) out.push(`shelf_suggestions: ${x.name}`);
  return out;
}

test("delete: unknown and already deleted books are a 404", async () => {
  const b = await start();
  try {
    const res = await b.app.inject({ method: "DELETE", url: "/api/books/no-such-book" });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(res.json(), { error: "Book not found" });
    const { book } = await b.library.addBook("a.epub", await epub("Once", "Someone"));
    assert.equal((await b.app.inject({ method: "DELETE", url: `/api/books/${book.id}` })).statusCode, 204);
    assert.equal((await b.app.inject({ method: "DELETE", url: `/api/books/${book.id}` })).statusCode, 404);
  } finally {
    await b.app.close();
  }
});

test("delete: everything tied to the book goes with it, search indexes included", async () => {
  const b = await start();
  try {
    const { book } = await b.library.addBook("a.epub", await epub("Doomed Volume", "Someone"));
    const { book: other } = await b.library.addBook("b.epub", await epub("Survivor", "Someone Else"));
    const id = book.id;
    // Highlights with notes and a bookmark, through the API.
    const hl = await b.app.inject({
      method: "POST",
      url: `/api/books/${id}/annotations`,
      payload: { kind: "highlight", locator: "epubcfi(/6/2!/4/2,/1:0,/1:9)", text: "zanzibarquote", note: "my marginal note" },
    });
    assert.equal(hl.statusCode, 201, hl.body);
    await b.app.inject({ method: "POST", url: `/api/books/${id}/annotations`, payload: { kind: "bookmark", locator: "epubcfi(/6/4)" } });
    // A deleted highlight leaves a soft-deleted row: that must go too.
    const gone = await b.app.inject({ method: "POST", url: `/api/books/${id}/annotations`, payload: { kind: "highlight", locator: "epubcfi(/6/6)", text: "old" } });
    await b.app.inject({ method: "DELETE", url: `/api/annotations/${gone.json().id}` });
    await b.app.inject({ method: "POST", url: `/api/books/${id}/tags`, payload: { name: "favourite" } });
    await b.app.inject({ method: "POST", url: `/api/books/${other.id}/tags`, payload: { name: "favourite" } });
    const shelf = b.library.createShelf("Keepers");
    b.library.addToShelf(shelf.id, id);
    b.library.addToShelf(shelf.id, other.id);
    await b.library.setUserCover(id, PNG);
    // What the background job leaves behind: page text, page numbers, step records.
    b.db.prepare("INSERT INTO page_text (book_id, page, text) VALUES (?, 1, 'quixotic words')").run(id);
    b.db.prepare("INSERT INTO page_text_status (book_id, pages, with_text) VALUES (?, 1, 1)").run(id);
    b.db.prepare("INSERT INTO page_labels (book_id, page, label) VALUES (?, 1, 'i')").run(id);
    b.db.prepare("INSERT INTO page_label_status (book_id, source, pages, numbered) VALUES (?, 'detected', 1, 1)").run(id);
    b.db.prepare("INSERT INTO page_label_override (book_id, first) VALUES (?, 1)").run(id);
    b.db.prepare("INSERT INTO book_jobs (book_id, step, version, result) VALUES (?, 'page-text', 1, 'done')").run(id);
    b.db.prepare("INSERT INTO shelf_suggestions (id, name, book_ids) VALUES ('s1', 'Mixed', ?)").run(JSON.stringify([id, other.id]));
    const before = row(b, id)!;
    assert.ok(leftovers(b.db, id).length >= 10, leftovers(b.db, id).join(", "));
    const previewDir = path.join(b.config.previews.dir, id);
    fs.mkdirSync(previewDir, { recursive: true });
    fs.writeFileSync(path.join(previewDir, "p1.webp"), "x");

    const res = await b.app.inject({ method: "DELETE", url: `/api/books/${id}` });
    assert.equal(res.statusCode, 204);

    assert.deepEqual(leftovers(b.db, id), []);
    assert.equal((await b.app.inject({ method: "GET", url: `/api/books/${id}` })).statusCode, 404);
    assert.equal((await b.app.inject({ method: "GET", url: `/api/books/${id}/annotations` })).statusCode, 404);
    // Nothing of it is found by library or notes search.
    for (const q of ["Doomed", "zanzibarquote", "marginal", "quixotic"]) {
      const s = await b.app.inject({ method: "GET", url: `/api/search?q=${q}` });
      assert.ok(!s.body.includes(id), `search for ${q}: ${s.body}`);
    }
    // Its files: the uploaded book, its cover and its previews.
    assert.ok(!fs.existsSync(path.join(b.root, before.file_key)), "the uploaded file is deleted");
    assert.ok(!fs.existsSync(path.join(b.root, before.cover_key!)), "the cover is deleted");
    assert.ok(!fs.existsSync(previewDir), "the previews are deleted");
    // The other book, its tag and the shared shelf are untouched.
    assert.ok(row(b, other.id));
    assert.deepEqual((b.db.prepare("SELECT book_id FROM shelf_books").all() as { book_id: string }[]).map((r) => r.book_id), [other.id]);
    assert.deepEqual(JSON.parse((b.db.prepare("SELECT book_ids FROM shelf_suggestions").get() as { book_ids: string }).book_ids), [other.id]);
    assert.deepEqual(b.library.getDetail(other.id).tags, ["favourite"]);
  } finally {
    await b.app.close();
  }
});

test("delete: an uploaded book's file is deleted and a scan doesn't bring the book back", async () => {
  const b = await start();
  try {
    const { book } = await b.library.addBook("up.epub", await epub("Uploaded", "Someone"));
    const key = row(b, book.id)!.file_key;
    assert.equal(b.library.getDetail(book.id).fromFolder, false);
    await b.app.inject({ method: "DELETE", url: `/api/books/${book.id}` });
    assert.ok(!fs.existsSync(path.join(b.root, key)));
    assert.ok(!fs.existsSync(path.dirname(path.join(b.root, key))), "the upload's folder isn't left behind empty");
    const scan = await b.library.scan();
    assert.equal(scan.imported, 0);
    assert.deepEqual(titles(b), []);
  } finally {
    await b.app.close();
  }
});

test("delete: an uploaded book's file that couldn't be removed is still not imported again", async () => {
  const b = await start();
  try {
    const { book } = await b.library.addBook("stuck.epub", await epub("Stuck", "Someone"));
    const key = row(b, book.id)!.file_key;
    // Rewritten by the job (so its hash no longer matches), then the delete fails (a share that went read-only).
    fs.appendFileSync(path.join(b.root, key), Buffer.alloc(64));
    const realDelete = b.storage.delete.bind(b.storage);
    b.storage.delete = async (k) => (k === key ? Promise.reject(new Error("read-only")) : realDelete(k));
    assert.equal((await b.app.inject({ method: "DELETE", url: `/api/books/${book.id}` })).statusCode, 204);
    assert.ok(fs.existsSync(path.join(b.root, key)));
    const scan = await b.library.scan();
    assert.equal(scan.imported, 0);
    assert.equal(scan.deleted, 1);
    assert.deepEqual(titles(b), []);
  } finally {
    await b.app.close();
  }
});

test("delete: a book found in the books folder keeps its file there, and scans leave it out from then on", async () => {
  const b = await start();
  try {
    const data = await epub("From The Folder", "Someone");
    const mine = path.join(b.root, "My Books", "folder.epub");
    fs.mkdirSync(path.dirname(mine), { recursive: true });
    fs.writeFileSync(mine, data);
    assert.equal((await b.library.scan()).imported, 1);
    const id = (b.db.prepare("SELECT id FROM books").get() as { id: string }).id;
    assert.equal(row(b, id)!.file_key, "My Books/folder.epub");
    // The app tells the owner that deleting leaves this file where it is.
    assert.equal(b.library.getDetail(id).fromFolder, true);
    assert.equal(b.library.overview().unshelved[0]!.fromFolder, true);

    assert.equal((await b.app.inject({ method: "DELETE", url: `/api/books/${id}` })).statusCode, 204);
    assert.deepEqual(fs.readFileSync(mine), data, "the owner's file is left exactly as it was");

    // Neither the next scan, nor one after a restart (nothing remembered in memory), nor a copy elsewhere brings it back.
    let scan = await b.library.scan();
    assert.deepEqual({ imported: scan.imported, deleted: scan.deleted }, { imported: 0, deleted: 1 });
    const fresh = new Library(b.db, b.storage, { background: false });
    fs.copyFileSync(mine, path.join(b.root, "copy-of-folder.epub"));
    scan = await fresh.scan();
    assert.deepEqual({ imported: scan.imported, deleted: scan.deleted }, { imported: 0, deleted: 2 });
    assert.deepEqual(titles(b), []);
    // The job may have rewritten the file in place: still left out at its path while the size is the same.
    fs.rmSync(path.join(b.root, "copy-of-folder.epub"));
    const size = fs.statSync(mine).size;
    const rewritten = Buffer.from(data);
    rewritten[rewritten.length - 1] ^= 1;
    assert.equal(rewritten.length, size);
    fs.writeFileSync(mine, rewritten);
    scan = await new Library(b.db, b.storage, { background: false }).scan();
    assert.equal(scan.imported, 0);

    // A different book saved over the same path is new: it is imported.
    fs.writeFileSync(mine, await epub("A Different Book Entirely", "Someone Else"));
    assert.equal((await b.library.scan()).imported, 1);
    assert.deepEqual(titles(b), ["A Different Book Entirely"]);
  } finally {
    await b.app.close();
  }
});

test("delete: uploading a deleted book again brings it back, and its folder copy counts as a duplicate", async () => {
  const b = await start();
  try {
    const data = await epub("Second Chance", "Someone");
    fs.writeFileSync(path.join(b.root, "chance.epub"), data);
    await b.library.scan();
    const id = (b.db.prepare("SELECT id FROM books").get() as { id: string }).id;
    await b.library.deleteBook(id);
    assert.equal(b.db.prepare("SELECT count(*) AS n FROM deleted_books").pluck().get(), 1);

    const again = await b.library.addBook("chance.epub", data);
    assert.equal(again.duplicate, false);
    assert.deepEqual(titles(b), ["Second Chance"]);
    assert.equal(b.db.prepare("SELECT count(*) AS n FROM deleted_books").pluck().get(), 0);
    const scan = await new Library(b.db, b.storage, { background: false }).scan();
    assert.deepEqual({ imported: scan.imported, skipped: scan.skipped }, { imported: 0, skipped: 1 });
  } finally {
    await b.app.close();
  }
});

async function bare() {
  const cfg = testConfig();
  const db = openDb(cfg.dbPath);
  const storage = new LocalStorage(cfg.storage.localPath!);
  await storage.check();
  return { db, storage, root: cfg.storage.localPath!, library: new Library(db, storage, { background: false }) };
}

test("delete: a job running for the book neither fails loudly, records anything, nor puts the file back", async () => {
  const { db, storage, root, library } = await bare();
  const { book } = await library.addBook("r.txt", Buffer.from("a text book that the job will rewrite"));
  const key = (db.prepare("SELECT file_key FROM books WHERE id = ?").get(book.id) as { file_key: string }).file_key;
  // The book is deleted while the job writes the rewritten file.
  const put = storage.put.bind(storage);
  storage.put = async (k, data, type) => {
    if (k === key) await library.deleteBook(book.id);
    return put(k, data, type);
  };
  const logs: string[] = [];
  const rewrite: JobStep = { name: "rewrite", version: 1, run: async (ctx) => (await ctx.replaceFile(Buffer.from("rewritten")), { status: "done" }) };
  const after: JobStep = { name: "after", version: 1, run: async () => ({ status: "done" }) };
  const jobs = new BookJobs(db, storage, [rewrite, after], { gapMs: 0, log: (m) => logs.push(m) });
  jobs.enqueue(book.id);
  await jobs.idle();
  assert.ok(!fs.existsSync(path.join(root, key)), "the rewritten file was taken away again");
  assert.ok(!fs.existsSync(path.dirname(path.join(root, key))), "and so was its folder");
  assert.equal(db.prepare("SELECT count(*) FROM books").pluck().get(), 0);
  assert.equal(db.prepare("SELECT count(*) FROM book_jobs").pluck().get(), 0);
  assert.deepEqual(logs, []);
  assert.equal((await library.scan()).imported, 0);
  db.close();
});

test("delete: a cover saved while the book is deleted is not left behind", async () => {
  const { db, storage, root, library } = await bare();
  const { book } = await library.addBook("c.epub", await epub("Covered", "Someone"));
  const put = storage.put.bind(storage);
  storage.put = async (k, data, type) => {
    if (k.startsWith("covers/")) await library.deleteBook(book.id);
    return put(k, data, type);
  };
  await assert.rejects(library.setUserCover(book.id, PNG), /not found/);
  assert.deepEqual(fs.readdirSync(path.join(root, "covers")), []);
  db.close();
});
