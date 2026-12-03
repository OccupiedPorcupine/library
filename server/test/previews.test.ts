import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import JSZip from "jszip";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db.js";
import { BookJobs } from "../src/jobs.js";
import { Library } from "../src/library.js";
import { hasPdftoppm, PreviewService, previewStep, registerPreviewService, resizeImageToWebp } from "../src/previews.js";
import { LocalStorage } from "../src/storage/local.js";
import { signIn, testConfig } from "./helpers.js";

const samplePdf = () => fs.readFileSync(new URL("./fixtures/sample.pdf", import.meta.url));
const tool = await hasPdftoppm();
const needsTool = tool ? {} : { skip: "pdftoppm is not installed" };

const webpSize = (b: Buffer) => {
  assert.equal(b.toString("latin1", 0, 4), "RIFF");
  assert.equal(b.toString("latin1", 8, 12), "WEBP");
  // lossy "VP8 " chunk: width and height are 14-bit values at offset 26
  const kind = b.toString("latin1", 12, 16);
  if (kind === "VP8X") return { w: b.readUIntLE(24, 3) + 1, h: b.readUIntLE(27, 3) + 1 };
  assert.equal(kind, "VP8 ");
  return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
};

type App = Awaited<ReturnType<typeof buildApp>>["app"];
async function upload(app: App, name: string, data: Buffer): Promise<string> {
  const boundary = "----previewtest";
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const res = await app.inject({
    method: "POST",
    url: "/api/books",
    payload: Buffer.concat([head, data, Buffer.from(`\r\n--${boundary}--\r\n`)]),
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  });
  const r = res.json().results[0];
  assert.ok(r.book, JSON.stringify(r));
  return r.book.id;
}

async function appWithBook() {
  const cfg = testConfig();
  const { app } = await buildApp(cfg, { logger: false, background: false });
  await signIn(app);
  return { app, cfg, bookId: await upload(app, "sample.pdf", samplePdf()) };
}

test("previews route: renders on request, ETag/304, headers, range and width checks", needsTool, async () => {
  const { app, bookId } = await appWithBook();
  const url = `/api/books/${bookId}/pages/2.webp`;
  const r = await app.inject({ url });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers["content-type"], "image/webp");
  assert.equal(r.headers["cache-control"], "private, max-age=31536000, immutable");
  const etag = String(r.headers.etag);
  assert.match(etag, /-p2-w1200"$/);
  const dim = webpSize(r.rawPayload);
  assert.equal(dim.w, 1200);
  assert.equal(dim.h, 1600); // 300 x 400 pt page

  const again = await app.inject({ url, headers: { "if-none-match": etag } });
  assert.equal(again.statusCode, 304);
  assert.equal(again.headers["cache-control"], "private, max-age=31536000, immutable");

  const thumb = await app.inject({ url: `${url}?w=160` });
  assert.equal(thumb.statusCode, 200);
  assert.equal(webpSize(thumb.rawPayload).w, 160);
  assert.notEqual(thumb.headers.etag, etag);
  assert.ok(thumb.rawPayload.length < r.rawPayload.length);

  assert.equal((await app.inject({ url: `/api/books/${bookId}/pages/4.webp` })).statusCode, 404, "past the last page");
  assert.equal((await app.inject({ url: `/api/books/${bookId}/pages/0.webp` })).statusCode, 404);
  assert.equal((await app.inject({ url: `/api/books/${bookId}/pages/x.webp` })).statusCode, 404);
  assert.equal((await app.inject({ url: `${url}?w=999` })).statusCode, 400);
  assert.equal((await app.inject({ url: `/api/books/nope/pages/1.webp` })).statusCode, 404);
  await app.close();
});

test("previews route: needs the login", async () => {
  const { app } = await buildApp(testConfig(), { logger: false, background: false });
  const bare = app.inject.bind(app);
  await signIn(app); // the owner exists now, but `bare` carries no session cookie
  assert.equal((await bare({ url: "/api/books/x/pages/1.webp" })).statusCode, 401);
  await app.close();
});

test("previews: deleting a book deletes its previews", needsTool, async () => {
  const { app, cfg, bookId } = await appWithBook();
  assert.equal((await app.inject({ url: `/api/books/${bookId}/pages/1.webp` })).statusCode, 200);
  const dir = path.join(cfg.previews.dir, bookId);
  assert.ok(fs.existsSync(dir));
  assert.equal((await app.inject({ method: "DELETE", url: `/api/books/${bookId}` })).statusCode, 204);
  assert.equal(fs.existsSync(dir), false);
  await app.close();
});

test("previews: the job step renders every page at both widths once, and skips what is there", needsTool, async () => {
  const cfg = testConfig();
  const db = openDb(cfg.dbPath);
  const storage = new LocalStorage(cfg.storage.localPath!);
  await storage.check();
  const library = new Library(db, storage, { background: false });
  const book = (await library.addBook("a.pdf", samplePdf())).book;
  const svc = new PreviewService(cfg.previews.dir, cfg.previews.maxBytes, async (b, to) => {
    const chunks: Buffer[] = [];
    for await (const c of (await storage.get(b.file_key)).stream) chunks.push(c as Buffer);
    fs.writeFileSync(to, Buffer.concat(chunks));
  });
  registerPreviewService(db, svc);
  const jobs = new BookJobs(db, storage, [previewStep], { gapMs: 0 });
  jobs.enqueue(book.id);
  await jobs.idle();
  const row = db.prepare("SELECT result FROM book_jobs WHERE book_id = ? AND step = 'previews'").get(book.id) as { result: string };
  assert.match(row.result, /^done/);
  const bookRow = db.prepare("SELECT * FROM books WHERE id = ?").get(book.id) as never;
  for (const p of [1, 2, 3]) for (const w of [160, 1200] as const) assert.ok(await svc.exists(bookRow, p, w), `page ${p} at ${w}`);
  assert.ok((await svc.size()) > 0);
  await svc.close();
  db.close();
});

test("previews: eviction removes the least recently opened books first and never the active one", async () => {
  const cfg = testConfig();
  const svc = new PreviewService(cfg.previews.dir, 3000, async () => {});
  const mk = (id: string, ageMin: number) => {
    const dir = path.join(cfg.previews.dir, id, "abc-1");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "1-1200.webp"), Buffer.alloc(1000));
    const used = path.join(cfg.previews.dir, id, ".used");
    fs.writeFileSync(used, "");
    const t = new Date(Date.now() - ageMin * 60_000);
    fs.utimesSync(used, t, t);
  };
  mk("old", 300);
  mk("mid", 200);
  mk("recent", 10);
  mk("newest", 1);
  assert.equal(await svc.size(), 4000);
  const removed = await svc.evict(["old"]); // "old" is in use, so "mid" goes instead
  assert.equal(removed, 2);
  assert.ok(fs.existsSync(path.join(cfg.previews.dir, "old")));
  assert.equal(fs.existsSync(path.join(cfg.previews.dir, "mid")), false);
  assert.equal(fs.existsSync(path.join(cfg.previews.dir, "recent")), false);
  assert.ok(fs.existsSync(path.join(cfg.previews.dir, "newest")));
  assert.equal(await svc.size(), 2000);
  await svc.close();
});

async function testPng(w: number, h: number): Promise<Buffer> {
  const { createCanvas } = await import("@napi-rs/canvas");
  const c = createCanvas(w, h);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#c33";
  ctx.fillRect(0, 0, w, h);
  return c.encode("png");
}

test("previews: resizing an image gives a WebP of the asked width", async () => {
  const png = await testPng(800, 1200);
  const out = await resizeImageToWebp(png, 160);
  const d = webpSize(out);
  assert.equal(d.w, 160);
  assert.equal(d.h, 240);
  assert.ok(out.length < png.length);
});

test("entry route: ?w=160 resizes image entries, with ETag and 304; bad widths and non-images are refused", async () => {
  const { app } = await buildApp(testConfig(), { logger: false, background: false });
  await signIn(app);
  const z = new JSZip();
  z.file("p1.png", await testPng(800, 1200));
  z.file("notes.txt", "hello");
  const id = await upload(app, "comic.cbz", await z.generateAsync({ type: "nodebuffer" }));
  const url = `/api/books/${id}/entry/p1.png`;
  const full = await app.inject({ url });
  const small = await app.inject({ url: `${url}?w=160` });
  assert.equal(small.statusCode, 200);
  assert.equal(small.headers["content-type"], "image/webp");
  assert.equal(small.headers["cache-control"], "private, max-age=31536000, immutable");
  assert.equal(webpSize(small.rawPayload).w, 160);
  assert.ok(small.rawPayload.length < full.rawPayload.length);
  assert.notEqual(small.headers.etag, full.headers.etag);
  assert.equal((await app.inject({ url: `${url}?w=160`, headers: { "if-none-match": String(small.headers.etag) } })).statusCode, 304);
  assert.equal((await app.inject({ url: `${url}?w=77` })).statusCode, 400);
  assert.equal((await app.inject({ url: `/api/books/${id}/entry/notes.txt?w=160` })).statusCode, 400);
  await app.close();
});
