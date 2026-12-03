import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import { openDb, type BookRow } from "../src/db.js";
import { BookJobs, type JobStep } from "../src/jobs.js";
import { hasQpdf, packPdfStep } from "../src/pdfPack.js";
import { Library } from "../src/library.js";
import { LocalStorage } from "../src/storage/local.js";
import { signIn, testConfig } from "./helpers.js";

const samplePdf = () => fs.readFileSync(new URL("./fixtures/sample.pdf", import.meta.url));
const noQpdf = { skip: "qpdf is not installed" };

async function setup() {
  const cfg = testConfig();
  const db = openDb(cfg.dbPath);
  const storage = new LocalStorage(cfg.storage.localPath!);
  await storage.check();
  const library = new Library(db, storage, { background: false });
  return { db, storage, library, cfg };
}

function recordingStep(name: string, calls: string[], extra: Partial<JobStep> = {}): JobStep {
  return {
    name,
    version: 1,
    async run(ctx) {
      calls.push(`${name}:${ctx.book.file_name}`);
      return { status: "done" };
    },
    ...extra,
  };
}

test("jobs: steps run in order, one book at a time, and are recorded", async () => {
  const { db, library, storage } = await setup();
  const a = (await library.addBook("a.pdf", samplePdf())).book;
  const calls: string[] = [];
  let running = 0;
  let overlap = false;
  const slow = (name: string): JobStep => ({
    name,
    version: 1,
    async run(ctx) {
      if (++running > 1) overlap = true;
      await new Promise((r) => setTimeout(r, 15));
      calls.push(`${name}:${ctx.book.id === a.id ? "a" : "b"}`);
      running--;
      return { status: "done" };
    },
  });
  const jobs = new BookJobs(db, storage, [slow("one"), slow("two"), slow("three")], { gapMs: 0 });
  const b = (await library.addBook("b.txt", Buffer.from("hello there, this is a text book"))).book;
  jobs.enqueue(a.id);
  jobs.enqueue(b.id);
  jobs.enqueue(a.id); // already queued: ignored
  await jobs.idle();
  assert.deepEqual(calls, ["one:a", "two:a", "three:a", "one:b", "two:b", "three:b"]);
  assert.equal(overlap, false);
  const rows = db.prepare("SELECT step, version FROM book_jobs WHERE book_id = ? ORDER BY at, step").all(a.id);
  assert.equal(rows.length, 3);
});

test("jobs: a step is done once; resume after a restart queues only what is left and runs new versions", async () => {
  const { db, library, storage } = await setup();
  const a = (await library.addBook("a.pdf", samplePdf())).book;
  const calls: string[] = [];
  const first = new BookJobs(db, storage, [recordingStep("s1", calls)], { gapMs: 0 });
  first.enqueue(a.id);
  await first.idle();
  first.enqueue(a.id);
  await first.idle();
  assert.deepEqual(calls, ["s1:a.pdf"], "not run again for the same version");

  // "Restart": a new runner with a step added after the first one, on the same database.
  calls.length = 0;
  const second = new BookJobs(db, storage, [recordingStep("s1", calls), recordingStep("s2", calls)], { gapMs: 0 });
  const b = (await library.addBook("b.txt", Buffer.from("another text book, different hash"))).book;
  assert.equal(second.resume(), 2);
  await second.idle();
  assert.deepEqual(calls.sort(), ["s1:b.txt", "s2:a.pdf", "s2:b.txt"]);

  // Raising a step's version runs it again everywhere.
  calls.length = 0;
  const third = new BookJobs(db, storage, [recordingStep("s1", calls, { version: 2 }), recordingStep("s2", calls)], { gapMs: 0 });
  assert.equal(third.resume(), 2);
  await third.idle();
  assert.deepEqual(calls.sort(), ["s1:a.pdf", "s1:b.txt"]);
  assert.equal(third.resume(), 0);
  void b;
});

test("jobs: appliesTo, unavailable and failing steps", async () => {
  const { db, library, storage } = await setup();
  const pdf = (await library.addBook("a.pdf", samplePdf())).book;
  const txt = (await library.addBook("b.txt", Buffer.from("plain text book contents"))).book;
  const calls: string[] = [];
  const logs: string[] = [];
  const steps: JobStep[] = [
    recordingStep("pdf-only", calls, { appliesTo: (b: BookRow) => b.format === "pdf" }),
    { name: "later", version: 1, run: async () => ({ status: "unavailable" }) },
    {
      name: "boom",
      version: 1,
      run: async () => {
        throw new Error("nope");
      },
    },
    recordingStep("last", calls),
  ];
  const jobs = new BookJobs(db, storage, steps, { gapMs: 0, log: (m) => logs.push(m) });
  jobs.enqueue(pdf.id);
  jobs.enqueue(txt.id);
  await jobs.idle();
  assert.deepEqual(calls, ["pdf-only:a.pdf", "last:a.pdf", "last:b.txt"], "a failing step does not stop the ones after it");
  assert.equal(logs.filter((m) => m.startsWith("step boom")).length, 2);
  const recorded = (id: string) => (db.prepare("SELECT step FROM book_jobs WHERE book_id = ? ORDER BY step").all(id) as { step: string }[]).map((r) => r.step);
  assert.deepEqual(recorded(pdf.id), ["last", "pdf-only"]);
  assert.deepEqual(recorded(txt.id), ["last"]);
  // Unavailable and failed steps are picked up again at the next start.
  assert.equal(new BookJobs(db, storage, steps, { gapMs: 0 }).resume(), 2);
});

test("jobs: a book deleted while its job is queued is skipped", async () => {
  const { db, library, storage } = await setup();
  const a = (await library.addBook("a.pdf", samplePdf())).book;
  const b = (await library.addBook("b.txt", Buffer.from("some other text book"))).book;
  const calls: string[] = [];
  const slow: JobStep = {
    name: "s",
    version: 1,
    async run(ctx) {
      await new Promise((r) => setTimeout(r, 20));
      calls.push(ctx.book.file_name);
      return { status: "done" };
    },
  };
  const jobs = new BookJobs(db, storage, [slow], { gapMs: 0 });
  jobs.enqueue(a.id);
  jobs.enqueue(b.id);
  await library.deleteBook(b.id); // while a's step is running
  await jobs.idle();
  assert.deepEqual(calls, ["a.pdf"]);
});

test("pack: rewrites a PDF, keeps its hash, bumps the file version and ETag", noQpdf.skip && !(await hasQpdf()) ? noQpdf : {}, async () => {
  const { db, library, storage, cfg } = await setup();
  const original = samplePdf();
  const a = (await library.addBook("a.pdf", original)).book;
  const before = db.prepare("SELECT * FROM books WHERE id = ?").get(a.id) as BookRow;
  const jobs = new BookJobs(db, storage, [packPdfStep], { gapMs: 0 });
  jobs.enqueue(a.id);
  await jobs.idle();
  const after = db.prepare("SELECT * FROM books WHERE id = ?").get(a.id) as BookRow;
  assert.equal(after.file_hash, before.file_hash, "the original hash is kept for duplicate detection");
  assert.equal(after.file_version, before.file_version + 1);
  const stored = fs.readFileSync(path.join(cfg.storage.localPath!, after.file_key));
  assert.equal(after.file_size, stored.length);
  assert.ok(stored.includes("/Type /ObjStm"), "page objects are packed into object streams");
  const row = db.prepare("SELECT result FROM book_jobs WHERE book_id = ?").get(a.id) as { result: string };
  assert.match(row.result, /^done/);
  // Uploading the original again is still recognised as a duplicate.
  assert.equal((await library.addBook("copy.pdf", original)).duplicate, true);
  // A second run does nothing: already done at this version.
  jobs.enqueue(a.id);
  await jobs.idle();
  assert.equal((db.prepare("SELECT file_version FROM books WHERE id = ?").get(a.id) as BookRow).file_version, after.file_version);
});

test("pack: leaves an already packed file alone", noQpdf.skip && !(await hasQpdf()) ? noQpdf : {}, async () => {
  const { db, library, storage } = await setup();
  const a = (await library.addBook("a.pdf", samplePdf())).book;
  const jobs = new BookJobs(db, storage, [packPdfStep], { gapMs: 0 });
  jobs.enqueue(a.id);
  await jobs.idle();
  const v = (db.prepare("SELECT file_version FROM books WHERE id = ?").get(a.id) as BookRow).file_version;
  // Pretend the step ran at an older version: it runs again but finds the file already packed.
  db.prepare("DELETE FROM book_jobs").run();
  jobs.enqueue(a.id);
  await jobs.idle();
  assert.equal((db.prepare("SELECT file_version FROM books WHERE id = ?").get(a.id) as BookRow).file_version, v);
  const row = db.prepare("SELECT result FROM book_jobs WHERE book_id = ?").get(a.id) as { result: string };
  assert.equal(row.result, "skipped: already packed");
});

test("pack: files above PACK_MAX_MB are skipped and no temp files are left", noQpdf.skip && !(await hasQpdf()) ? noQpdf : {}, async () => {
  const { db, library, storage } = await setup();
  const a = (await library.addBook("a.pdf", samplePdf())).book;
  // A temp folder of our own: the shared one also gets library-qpdf-* folders from test files running in parallel.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pack-skip-"));
  const oldTmp = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  process.env.PACK_MAX_MB = "0.000001";
  try {
    const jobs = new BookJobs(db, storage, [packPdfStep], { gapMs: 0 });
    jobs.enqueue(a.id);
    await jobs.idle();
  } finally {
    delete process.env.PACK_MAX_MB;
    if (oldTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = oldTmp;
  }
  const row = db.prepare("SELECT result FROM book_jobs WHERE book_id = ?").get(a.id) as { result: string };
  assert.equal(row.result, "skipped: larger than PACK_MAX_MB");
  assert.deepEqual(fs.readdirSync(tmp), []);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("pack: a linearized PDF is repacked (linearized files are slow for pdf.js)", noQpdf.skip && !(await hasQpdf()) ? noQpdf : {}, async () => {
  const { db, library, storage, cfg } = await setup();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lin-"));
  fs.writeFileSync(path.join(dir, "in.pdf"), samplePdf());
  execFileSync("qpdf", ["--linearize", path.join(dir, "in.pdf"), path.join(dir, "lin.pdf")]);
  const lin = fs.readFileSync(path.join(dir, "lin.pdf"));
  assert.ok(lin.subarray(0, 1024).includes("/Linearized"));
  const a = (await library.addBook("lin.pdf", lin)).book;
  const jobs = new BookJobs(db, storage, [packPdfStep], { gapMs: 0 });
  jobs.enqueue(a.id);
  await jobs.idle();
  const row = db.prepare("SELECT * FROM books WHERE id = ?").get(a.id) as BookRow;
  const stored = fs.readFileSync(path.join(cfg.storage.localPath!, row.file_key));
  assert.ok(!stored.subarray(0, 1024).includes("/Linearized"));
  assert.ok(stored.includes("/Type /ObjStm"));
  assert.equal(row.file_version, 2);
});

test("book file route: ETag, 304, If-Range, ranges and HEAD", async () => {
  const cfg = testConfig();
  const { app } = await buildApp(cfg, { logger: false, background: false });
  await signIn(app);
  const boundary = "----t";
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
    samplePdf(),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const up = await app.inject({ method: "POST", url: "/api/books", payload: body, headers: { "content-type": `multipart/form-data; boundary=${boundary}` } });
  const id = up.json().results[0].book.id as string;
  const url = `/api/books/${id}/file`;

  const full = await app.inject({ url });
  assert.equal(full.statusCode, 200);
  const etag = String(full.headers.etag);
  assert.match(etag, /^"[0-9a-f]{64}-1"$/);
  assert.equal(full.headers["cache-control"], "private, max-age=31536000, immutable");
  assert.equal(full.headers["accept-ranges"], "bytes");
  assert.equal(Number(full.headers["content-length"]), samplePdf().length);
  assert.equal(full.headers["content-encoding"], undefined);

  const head = await app.inject({ method: "HEAD", url });
  assert.equal(head.statusCode, 200);
  assert.equal(Number(head.headers["content-length"]), samplePdf().length);

  const same = await app.inject({ url, headers: { "if-none-match": etag } });
  assert.equal(same.statusCode, 304);
  assert.equal(same.headers["cache-control"], "private, max-age=31536000, immutable");

  const part = await app.inject({ url, headers: { range: "bytes=0-9", "if-range": etag } });
  assert.equal(part.statusCode, 206);
  assert.equal(part.headers.etag, etag);
  assert.equal(part.headers["content-range"], `bytes 0-9/${samplePdf().length}`);
  assert.equal(part.rawPayload.length, 10);

  const stale = await app.inject({ url, headers: { range: "bytes=0-9", "if-range": '"old-1"' } });
  assert.equal(stale.statusCode, 200, "a range for another version is answered with the whole file");
  await app.close();
});
