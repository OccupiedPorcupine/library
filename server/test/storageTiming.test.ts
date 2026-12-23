import JSZip from "jszip";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { buildApp } from "../src/app.js";
import { LocalStorage } from "../src/storage/local.js";
import type { Storage } from "../src/storage/index.js";
import { serverTimingHeader, summarize, timedStorage } from "../src/storageTiming.js";
import { signIn, testConfig } from "./helpers.js";

type Built = Awaited<ReturnType<typeof buildApp>>;
let counter = 0;

async function cbz(): Promise<Buffer> {
  const z = new JSZip();
  // No images: the cover step would try to decode them.
  z.file("p001.txt", "first entry", { compression: "STORE" });
  z.file("p002.xhtml", "chapter text, repeated. ".repeat(2000), { compression: "DEFLATE" });
  return z.generateAsync({ type: "nodebuffer", comment: `timing${counter++}` });
}

async function upload(b: Built, name: string, data: Buffer): Promise<string> {
  const boundary = "----timingtest";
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

/** Local storage whose reads take at least `ms` before the first byte, like a slow NAS. */
function slowStorage(root: string, ms: number): Storage {
  const inner = new LocalStorage(root);
  const slow = Object.create(inner) as Storage;
  slow.get = async (key, range) => {
    await new Promise((r) => setTimeout(r, ms));
    return inner.get(key, range);
  };
  return slow;
}

const metric = (header: string, name: string) => {
  const m = new RegExp(`(?:^|, )${name};dur=([\\d.]+)(?:;desc="([^"]*)")?`).exec(header);
  return m ? { dur: Number(m[1]), desc: m[2] } : null;
};

describe("storage timing off (the default)", () => {
  let b: Built;
  before(async () => {
    b = await buildApp(testConfig(), { logger: false, background: false });
    await signIn(b.app);
  });
  after(() => b.app.close());

  test("sends no Server-Timing header", async () => {
    const id = await upload(b, "a.cbz", await cbz());
    const res = await b.app.inject({ url: `/api/books/${id}/file`, headers: { range: "bytes=0-99" } });
    assert.equal(res.statusCode, 206);
    assert.equal(res.headers["server-timing"], undefined);
    const entry = await b.app.inject(`/api/books/${id}/entry/p002.xhtml`);
    assert.equal(entry.statusCode, 200);
    assert.equal(entry.headers["server-timing"], undefined);
  });

  test("leaves the storage unwrapped", () => {
    assert.ok(b.storage instanceof LocalStorage);
  });
});

describe("storage timing on", () => {
  let b: Built;
  let file: Buffer;
  let id: string;
  before(async () => {
    const cfg = testConfig();
    cfg.storageTiming = { header: true, log: false };
    b = await buildApp(cfg, { logger: false, background: false, storage: slowStorage(cfg.storage.localPath, 30) });
    await signIn(b.app);
    file = await cbz();
    id = await upload(b, "b.cbz", file);
  });
  after(() => b.app.close());

  test("a range request reports the storage read, its first byte and its size", async () => {
    const res = await b.app.inject({ url: `/api/books/${id}/file`, headers: { range: "bytes=10-109" } });
    assert.equal(res.statusCode, 206);
    assert.deepEqual(res.rawPayload, file.subarray(10, 110));
    const h = String(res.headers["server-timing"]);
    const storage = metric(h, "storage");
    assert.ok(storage, h);
    assert.equal(storage.desc, "reads=1 bytes=100");
    assert.ok(storage.dur >= 25, `storage ${storage.dur} ms should include the 30 ms delay`);
    const ttfb = metric(h, "storage-ttfb");
    assert.ok(ttfb && ttfb.dur >= 25 && ttfb.dur <= storage.dur, h);
    const app = metric(h, "app");
    assert.ok(app && app.dur >= storage.dur, h);
  });

  test("the entry route adds up its reads (zip tail, then the entry)", async () => {
    const other = await upload(b, "c.cbz", await cbz());
    const first = await b.app.inject(`/api/books/${other}/entry/p002.xhtml`);
    assert.equal(first.statusCode, 200);
    assert.equal(first.body, "chapter text, repeated. ".repeat(2000));
    const h1 = String(first.headers["server-timing"]);
    const s1 = metric(h1, "storage");
    assert.ok(s1, h1);
    assert.match(s1.desc!, /^reads=2 bytes=\d+$/);
    assert.ok(s1.dur >= 50, `two slow reads: ${s1.dur} ms`);
    // The directory is cached now: one read for the next entry.
    const second = await b.app.inject(`/api/books/${other}/entry/p001.txt`);
    assert.match(metric(String(second.headers["server-timing"]), "storage")!.desc!, /^reads=1 /);
  });

  test("a whole-file download is streamed and reports how long storage took to open", async () => {
    const res = await b.app.inject(`/api/books/${id}/file`);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.rawPayload, file);
    const h = String(res.headers["server-timing"]);
    assert.ok(metric(h, "storage-open"), h);
    assert.match(h, /streaming=1/);
  });

  test("routes without storage reads get no header", async () => {
    const res = await b.app.inject("/api/library");
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["server-timing"], undefined);
  });

  test("storage use outside a request is not timed and still works", async () => {
    const row = b.library.getBook(id);
    const obj = await b.storage.get(row.file_key, { start: 0, end: 3 });
    const chunks: Buffer[] = [];
    for await (const c of obj.stream) chunks.push(c as Buffer);
    assert.deepEqual(Buffer.concat(chunks), file.subarray(0, 4));
  });
});

describe("timedStorage", () => {
  test("keeps the optional methods only when the driver has them", () => {
    const inner = new LocalStorage("/tmp/nowhere");
    const t = timedStorage(inner);
    assert.equal(t.name, "local");
    assert.equal(typeof t.putFile, "function");
    assert.equal(typeof t.watch, "function");
    const bare = timedStorage({ ...inner, name: "bare", putFile: undefined, watch: undefined } as unknown as Storage);
    assert.equal(bare.putFile, undefined);
    assert.equal(bare.watch, undefined);
  });

  test("the header sums finished reads and names the first byte of the first", () => {
    const reads = [
      { key: "k", openMs: 1, ttfbMs: 2.04, readMs: 3, bytes: 10 },
      { key: "k", openMs: 1, ttfbMs: 1, readMs: 4.5, bytes: 20 },
    ];
    assert.deepEqual(summarize(reads), { reads: 2, streaming: 0, bytes: 30, readMs: 7.5, openMs: 2, ttfbMs: 2.04 });
    assert.equal(serverTimingHeader(reads, 9.99), 'storage;dur=7.5;desc="reads=2 bytes=30", storage-ttfb;dur=2, app;dur=10');
  });
});
