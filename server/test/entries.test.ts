import JSZip from "jszip";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { buildApp } from "../src/app.js";
import { epub, signIn, testConfig } from "./helpers.js";

type Built = Awaited<ReturnType<typeof buildApp>>;
let b: Built;
const big = "chapter text, repeated. ".repeat(2000);
const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
let counter = 0;

async function cbz(): Promise<Buffer> {
  const z = new JSZip();
  z.file("p001.png", png, { compression: "STORE" });
  z.file("p002.xhtml", big, { compression: "DEFLATE" });
  z.file("dir/p003.jpg", Buffer.from("jpegish"), { compression: "STORE" });
  z.folder("empty");
  // A unique comment keeps every upload a different book (duplicates are detected by hash).
  return z.generateAsync({ type: "nodebuffer", comment: `hello${counter++}` });
}

async function upload(name: string, data: Buffer): Promise<string> {
  const boundary = "----entrytest";
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const res = await b.app.inject({
    method: "POST",
    url: "/api/books",
    payload: Buffer.concat([head, data, tail]),
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  });
  const r = res.json().results[0];
  assert.ok(r.book, JSON.stringify(r));
  return r.book.id;
}

/** Replaces the stored bytes of a book (keeping its row) to test damaged archives. */
async function corrupt(id: string, f: (d: Buffer) => Buffer) {
  const row = b.library.getBook(id);
  const obj = await b.storage.get(row.file_key);
  const chunks: Buffer[] = [];
  for await (const c of obj.stream) chunks.push(c as Buffer);
  const next = f(Buffer.concat(chunks));
  await b.storage.put(row.file_key, next);
  b.db.prepare("UPDATE books SET file_size = ?, file_hash = ? WHERE id = ?").run(next.length, `x${Math.random()}`, id);
}

const CD = Buffer.from([0x50, 0x4b, 0x01, 0x02]);

before(async () => {
  b = await buildApp(testConfig(), { logger: false, background: false });
  await signIn(b.app);
});
after(() => b.app.close());

test("lists entries with sizes and compression, skipping folders", async () => {
  const id = await upload("a.cbz", await cbz());
  const res = await b.app.inject(`/api/books/${id}/entries`);
  assert.equal(res.statusCode, 200);
  const j = res.json();
  assert.match(j.comment, /^hello/);
  const by = Object.fromEntries(j.entries.map((e: { name: string }) => [e.name, e]));
  assert.deepEqual(Object.keys(by).sort(), ["dir/p003.jpg", "p001.png", "p002.xhtml"]);
  assert.equal(by["p001.png"].method, 0);
  assert.equal(by["p001.png"].size, png.length);
  assert.equal(by["p002.xhtml"].method, 8);
  assert.equal(by["p002.xhtml"].size, big.length);
  assert.ok(by["p002.xhtml"].csize < big.length);
  assert.match(String(res.headers["cache-control"]), /immutable/);
});

test("serves a stored entry and a deflated entry with type, ETag and caching", async () => {
  const id = await upload("b.cbz", await cbz());
  const s = await b.app.inject(`/api/books/${id}/entry/p001.png`);
  assert.equal(s.statusCode, 200);
  assert.deepEqual(s.rawPayload, png);
  assert.equal(s.headers["content-type"], "image/png");
  assert.equal(s.headers["cache-control"], "private, max-age=31536000, immutable");
  const etag = String(s.headers.etag);
  assert.ok(etag);
  const d = await b.app.inject(`/api/books/${id}/entry/p002.xhtml`);
  assert.equal(d.body, big);
  assert.equal(d.headers["content-type"], "application/xhtml+xml");
  assert.notEqual(d.headers.etag, etag);
  assert.match(String(d.headers["content-security-policy"]), /sandbox/);
  const nested = await b.app.inject(`/api/books/${id}/entry/dir/p003.jpg`);
  assert.equal(nested.body, "jpegish");
  const again = await b.app.inject({ method: "GET", url: `/api/books/${id}/entry/p001.png`, headers: { "if-none-match": etag } });
  assert.equal(again.statusCode, 304);
});

test("works for an EPUB too, and refuses other formats", async () => {
  const id = await upload("c.epub", await epub("T", "A"));
  const res = await b.app.inject(`/api/books/${id}/entry/META-INF/container.xml`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /rootfile/);
  const txt = await upload("n.txt", Buffer.from("plain text book"));
  assert.equal((await b.app.inject(`/api/books/${txt}/entries`)).statusCode, 422);
});

test("missing entries and unknown books are 404", async () => {
  const id = await upload("d.cbz", await cbz());
  assert.equal((await b.app.inject(`/api/books/${id}/entry/nope.png`)).statusCode, 404);
  assert.equal((await b.app.inject(`/api/books/${id}/entry/empty/`)).statusCode, 404);
  assert.equal((await b.app.inject(`/api/books/missing/entries`)).statusCode, 404);
});

test("refuses path traversal and odd names", async () => {
  const id = await upload("e.cbz", await cbz());
  for (const p of ["%2e%2e/p001.png", "..%2fp001.png", "p001.png%00", "dir%5cp003.jpg", "%2fetc/passwd"]) {
    const res = await b.app.inject(`/api/books/${id}/entry/${p}`);
    assert.ok(res.statusCode >= 400 && res.statusCode < 500, `${p} -> ${res.statusCode}`);
  }
});

test("falls back (422) for zip64, encrypted, odd methods and damaged archives", async () => {
  const setU16 = (d: Buffer, off: number, v: number) => (d.writeUInt16LE(v, d.indexOf(CD) + off), d);
  // Encrypted flag in the central directory.
  let id = await upload("f1.cbz", await cbz());
  await corrupt(id, (d) => setU16(d, 8, 1));
  assert.equal((await b.app.inject(`/api/books/${id}/entries`)).statusCode, 422);
  // Unsupported compression method (bzip2).
  id = await upload("f2.cbz", await cbz());
  await corrupt(id, (d) => setU16(d, 10, 12));
  assert.equal((await b.app.inject(`/api/books/${id}/entries`)).statusCode, 422);
  // zip64 locator in front of the end record.
  id = await upload("f3.cbz", await cbz());
  await corrupt(id, (d) => {
    const e = d.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    return Buffer.concat([d.subarray(0, e), loc, d.subarray(e)]);
  });
  assert.equal((await b.app.inject(`/api/books/${id}/entries`)).statusCode, 422);
  // Truncated: no end record.
  id = await upload("f4.cbz", await cbz());
  await corrupt(id, (d) => d.subarray(0, d.length - 40));
  assert.equal((await b.app.inject(`/api/books/${id}/entries`)).statusCode, 422);
  // Garbage.
  id = await upload("f5.cbz", await cbz());
  await corrupt(id, (d) => Buffer.alloc(d.length, 7));
  assert.equal((await b.app.inject(`/api/books/${id}/entries`)).statusCode, 422);
});

test("a deflated entry that inflates past its declared size is refused (zip bomb)", async () => {
  const z = new JSZip();
  z.file("bomb.txt", Buffer.alloc(1_000_000, 0), { compression: "DEFLATE" });
  const id = await upload("bomb.cbz", await z.generateAsync({ type: "nodebuffer" }));
  // Lie in the central directory: claim 100 bytes.
  await corrupt(id, (d) => {
    d.writeUInt32LE(100, d.indexOf(CD) + 24);
    return d;
  });
  assert.equal((await b.app.inject(`/api/books/${id}/entry/bomb.txt`)).statusCode, 422);
});

test("an entry declared bigger than the cap is refused without reading it", async () => {
  const id = await upload("huge.cbz", await cbz());
  await corrupt(id, (d) => {
    const cd = d.indexOf(CD);
    d.writeUInt32LE(200 * 1024 * 1024, cd + 24);
    d.writeUInt16LE(8, cd + 10);
    return d;
  });
  const list = (await b.app.inject(`/api/books/${id}/entries`)).json();
  const name = list.entries[0].name;
  assert.equal((await b.app.inject(`/api/books/${id}/entry/${name}`)).statusCode, 422);
});
