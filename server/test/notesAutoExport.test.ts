import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { buildApp } from "../src/app.js";
import { MANIFEST, NotesAutoExport } from "../src/notesAutoExport.js";
import { epub, signIn, testConfig } from "./helpers.js";

async function setup() {
  const cfg = testConfig();
  const { app, library, db } = await buildApp(cfg, { logger: false, background: false });
  await signIn(app);
  let n = 0;
  const add = async (title: string) => (await library.addBook(`${title}.epub`, await epub(title, `Author ${++n}`))).book.id;
  const annotate = async (bookId: string, text: string) => {
    const res = await app.inject({ method: "POST", url: `/api/books/${bookId}/annotations`, payload: { kind: "highlight", locator: "epubcfi(/6/4!/4/2)", text, fraction: 0.5 } });
    assert.equal(res.statusCode, 201);
    return res.json().id as string;
  };
  const dir = path.join(cfg.dataDir, "export");
  const logs: string[] = [];
  const writer = new NotesAutoExport(db, dir, { publicUrl: "https://lib.example", delayMs: 20, log: (m) => logs.push(m) });
  return { app, db, add, annotate, dir, writer, logs };
}

const ls = (dir: string) => fs.readdirSync(dir).filter((f) => !f.startsWith(".")).sort();

test("auto export writes one file per book with notes, rewrites only on change, renames on a new title and removes files whose notes are gone", async () => {
  const { app, db, add, annotate, dir, writer } = await setup();
  try {
    const a = await add("First Book");
    const b = await add("Second Book");
    await add("Nothing Marked");
    await annotate(a, "alpha");
    const bNote = await annotate(b, "beta");

    let r = (await writer.run())!;
    assert.deepEqual(r.written.sort(), ["First Book.md", "Second Book.md"]);
    assert.deepEqual(ls(dir), ["First Book.md", "Second Book.md"]);
    const first = fs.readFileSync(path.join(dir, "First Book.md"), "utf8");
    assert.match(first, /^> alpha$/m);
    assert.match(first, /\[Open in Library\]\(https:\/\/lib\.example\/#read=/, "links use PUBLIC_URL");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), "utf8")).files, { [a]: "First Book.md", [b]: "Second Book.md" });

    r = (await writer.run())!;
    assert.deepEqual(r.written, [], "nothing changed, nothing written (the export date alone doesn't count)");

    // A new title renames the file (and keeps it the same file).
    db.prepare("UPDATE books SET title = 'First Book: Revised' WHERE id = ?").run(a);
    r = (await writer.run())!;
    assert.deepEqual(r.renamed, [["First Book.md", "First Book Revised.md"]]);
    assert.deepEqual(r.written, ["First Book Revised.md"]);
    assert.deepEqual(ls(dir), ["First Book Revised.md", "Second Book.md"]);

    // All of a book's notes deleted: its file goes.
    await app.inject({ method: "DELETE", url: `/api/annotations/${bNote}` });
    r = (await writer.run())!;
    assert.deepEqual(r.removed, ["Second Book.md"]);
    assert.deepEqual(ls(dir), ["First Book Revised.md"]);
    assert.deepEqual(Object.values(JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), "utf8")).files), ["First Book Revised.md"]);
  } finally {
    await writer.close();
    await app.close();
  }
});

test("auto export doesn't overwrite other files in the folder, and never touches anything outside it", async () => {
  const { app, add, annotate, dir, writer } = await setup();
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "Mine.md"), "my own note\n");
    fs.writeFileSync(path.join(dir, "Unrelated.md"), "keep me\n");
    const id = await add("Mine");
    await annotate(id, "quoted");
    const r = (await writer.run())!;
    assert.equal(fs.readFileSync(path.join(dir, "Mine.md"), "utf8"), "my own note\n");
    assert.match(r.written[0]!, /^Mine \([\w-]{8}\)\.md$/, "the book's file gets another name");
    // A manifest naming a path outside the folder is ignored, not followed.
    fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify({ files: { ghost: "../outside.md", ghost2: "Unrelated.md" } }));
    fs.writeFileSync(path.join(dir, "..", "outside.md"), "outside\n");
    await writer.run();
    assert.ok(fs.existsSync(path.join(dir, "..", "outside.md")));
    // "Unrelated.md" was named in the (tampered) manifest, so it counts as ours and goes; a path elsewhere never does.
    assert.ok(!fs.existsSync(path.join(dir, "Unrelated.md")));
  } finally {
    await writer.close();
    await app.close();
  }
});

test("auto export survives write errors and tries again later", async () => {
  const { app, add, annotate, dir, writer, logs } = await setup();
  try {
    await annotate(await add("Book"), "q");
    // The folder's path is a file: nothing can be written.
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.writeFileSync(dir, "not a folder");
    assert.equal(await writer.run(), null, "a failed run reports nothing and doesn't throw");
    assert.ok(logs.some((l) => l.includes("failed")));
    fs.rmSync(dir);
    const r = (await writer.run())!;
    assert.deepEqual(r.written, ["Book.md"], "fine once the folder is there");

    // A file that can't be replaced (a folder in its way) is logged; the others are still written.
    fs.rmSync(path.join(dir, "Book.md"));
    fs.mkdirSync(path.join(dir, "Book.md"));
    await annotate(await add("Other"), "q2");
    const r2 = (await writer.run())!;
    assert.equal(r2.errors, 1);
    assert.deepEqual(r2.written, ["Other.md"]);
  } finally {
    await writer.close();
    await app.close();
  }
});

test("pokes are debounced into one refresh", async () => {
  const { app, add, annotate, dir, writer } = await setup();
  try {
    await annotate(await add("Debounced"), "q");
    writer.poke();
    writer.poke();
    assert.ok(writer.pending);
    assert.ok(!fs.existsSync(dir), "nothing yet");
    await new Promise((r) => setTimeout(r, 60));
    await writer.flush();
    assert.deepEqual(ls(dir), ["Debounced.md"]);
  } finally {
    await writer.close();
    await app.close();
  }
});

test("with EXPORT_DIR, the app writes at startup and after notes change", async () => {
  const cfg = testConfig();
  cfg.exportDir = path.join(cfg.dataDir, "vault");
  const { app, library } = await buildApp(cfg, { logger: false, background: false });
  try {
    await signIn(app);
    await app.ready();
    const writer = app.notesAutoExport!;
    assert.ok(writer);
    await writer.flush();
    assert.ok(fs.existsSync(path.join(cfg.exportDir, MANIFEST)), "startup run");

    const { book } = await library.addBook("Live.epub", await epub("Live", "Writer"));
    assert.ok(!writer.pending);
    await app.inject({ url: `/api/books/${book.id}/annotations` });
    assert.ok(!writer.pending, "reading doesn't trigger a refresh");
    const res = await app.inject({ method: "POST", url: `/api/books/${book.id}/annotations`, payload: { kind: "highlight", locator: "epubcfi(/6/4!/4/2)", text: "live", fraction: 0.1 } });
    assert.equal(res.statusCode, 201);
    assert.ok(writer.pending, "a new highlight schedules one");
    await writer.flush();
    assert.match(fs.readFileSync(path.join(cfg.exportDir, "Live.md"), "utf8"), /^> live$/m);
  } finally {
    await app.close();
  }
});
