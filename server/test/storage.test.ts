import { CreateBucketCommand, HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LocalStorage } from "../src/storage/local.js";
import { S3Storage } from "../src/storage/s3.js";
import type { Storage } from "../src/storage/index.js";

/*
 * The same behaviour checks run against every storage driver. S3 runs against any S3-compatible
 * server (CI starts SeaweedFS) and is skipped unless S3_TEST_ENDPOINT is set:
 *   S3_TEST_ENDPOINT=http://127.0.0.1:9000 S3_TEST_ACCESS_KEY_ID=... S3_TEST_SECRET_ACCESS_KEY=... [S3_TEST_BUCKET=library-test]
 */
async function read(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

async function listed(s: Storage, prefix?: string) {
  const out: { key: string; size: number }[] = [];
  for await (const o of s.list(prefix)) out.push({ key: o.key, size: o.size });
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

function suite(name: string, make: () => Promise<Storage>, skip?: string) {
  const opts = skip ? { skip } : {};
  // 1 KB of bytes where every position is recognisable.
  const data = Buffer.from(Array.from({ length: 1024 }, (_, i) => i % 251));
  const run = `t-${crypto.randomUUID().slice(0, 8)}`;
  const key = (n: string) => `${run}/${n}`;

  test(`${name}: check, put and get`, opts, async () => {
    const s = await make();
    await s.check();
    await s.put(key("books/a/file.bin"), data, "application/octet-stream");
    const obj = await s.get(key("books/a/file.bin"));
    assert.equal(obj.size, data.length);
    assert.deepEqual(await read(obj.stream), data);
    // Putting again replaces the file.
    await s.put(key("books/a/file.bin"), Buffer.from("new"));
    assert.equal((await read((await s.get(key("books/a/file.bin"))).stream)).toString(), "new");
    await s.delete(key("books/a/file.bin"));
  });

  test(`${name}: putFile stores a local file, replaces atomically and leaves no temp file`, opts, async () => {
    const s = await make();
    if (!s.putFile) return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "putfile-"));
    const src = path.join(dir, "src.bin");
    fs.writeFileSync(src, data);
    await s.put(key("pf.bin"), Buffer.from("old"));
    await s.putFile(key("pf.bin"), src, "application/octet-stream");
    assert.deepEqual(await read((await s.get(key("pf.bin"))).stream), data);
    assert.equal((await s.head(key("pf.bin")))?.size, data.length);
    const keys: string[] = [];
    for await (const o of s.list(run)) keys.push(o.key);
    assert.ok(!keys.some((k) => k.endsWith(".part")), "no .part file left behind");
    assert.ok(fs.existsSync(src), "the source file is left for the caller to remove");
    await s.delete(key("pf.bin"));
  });

  test(`${name}: get with byte ranges`, opts, async () => {
    const s = await make();
    await s.put(key("range.bin"), data);
    for (const [start, end] of [
      [0, 0],
      [0, 99],
      [100, 199],
      [1000, 1023],
      [1023, 1023],
    ] as const) {
      const obj = await s.get(key("range.bin"), { start, end });
      assert.deepEqual(await read(obj.stream), data.subarray(start, end + 1), `bytes ${start}-${end}`);
      assert.equal(obj.size, data.length, "size is the whole object, not the range");
    }
    await s.delete(key("range.bin"));
  });

  test(`${name}: head`, opts, async () => {
    const s = await make();
    assert.equal(await s.head(key("missing.bin")), null);
    await s.put(key("head.bin"), data);
    assert.equal((await s.head(key("head.bin")))?.size, data.length);
    await s.delete(key("head.bin"));
    assert.equal(await s.head(key("head.bin")), null);
  });

  test(`${name}: get on a missing key fails`, opts, async () => {
    const s = await make();
    await assert.rejects(() => s.get(key("nope.bin")));
  });

  test(`${name}: delete is quiet about missing keys`, opts, async () => {
    const s = await make();
    await s.delete(key("never-existed.bin"));
    await s.put(key("gone.bin"), data);
    await s.delete(key("gone.bin"));
    assert.equal(await s.head(key("gone.bin")), null);
  });

  test(`${name}: list under a prefix`, opts, async () => {
    const s = await make();
    await s.put(key("books/1/one.epub"), Buffer.alloc(10));
    await s.put(key("books/2/two.pdf"), Buffer.alloc(20));
    await s.put(key("covers/1.jpg"), Buffer.alloc(5));
    assert.deepEqual(await listed(s, key("books")), [
      { key: key("books/1/one.epub"), size: 10 },
      { key: key("books/2/two.pdf"), size: 20 },
    ]);
    assert.deepEqual((await listed(s, `${run}/`)).map((o) => o.key), [key("books/1/one.epub"), key("books/2/two.pdf"), key("covers/1.jpg")]);
    assert.deepEqual(await listed(s, key("nothing-here")), []);
    for (const k of ["books/1/one.epub", "books/2/two.pdf", "covers/1.jpg"]) await s.delete(key(k));
    assert.deepEqual(await listed(s, `${run}/`), []);
  });
}

// Local folder.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "library-storage-"));
suite("local storage", async () => new LocalStorage(root));

test("local storage: refuses keys that leave its folder, and ignores leftovers", async () => {
  const s = new LocalStorage(root);
  await assert.rejects(() => s.put("../escape.txt", Buffer.from("x")), /escapes/);
  await assert.rejects(() => s.get("../../etc/passwd"), /escapes/);
  fs.writeFileSync(path.join(root, ".hidden"), "x");
  await s.put("visible/a.txt", Buffer.from("a"));
  assert.deepEqual((await listed(s)).filter((o) => o.key.endsWith(".hidden")), []);
});

test("local storage: removeEmptyFolder removes only an empty folder, and never the root", async () => {
  const s = new LocalStorage(root);
  await s.put("books/empty-me/a.epub", Buffer.from("a"));
  await s.delete("books/empty-me/a.epub");
  await s.removeEmptyFolder("books/empty-me");
  assert.ok(!fs.existsSync(path.join(root, "books/empty-me")), "the empty folder is gone");
  assert.ok(fs.existsSync(path.join(root, "books")), "its parent stays");
  await s.put("books/keep-me/b.epub", Buffer.from("b"));
  await s.removeEmptyFolder("books/keep-me");
  assert.equal(fs.readFileSync(path.join(root, "books/keep-me/b.epub"), "utf8"), "b", "a folder with a file in it stays");
  await s.removeEmptyFolder("books/never-existed");
  await s.removeEmptyFolder("");
  assert.ok(fs.existsSync(root), "the root stays");
  await assert.rejects(() => s.removeEmptyFolder("../outside"), /escapes/);
});

// S3-compatible server (SeaweedFS in CI).
const endpoint = process.env.S3_TEST_ENDPOINT;
const s3cfg = {
  endpoint,
  region: "us-east-1",
  bucket: process.env.S3_TEST_BUCKET ?? "library-test",
  accessKeyId: process.env.S3_TEST_ACCESS_KEY_ID ?? "",
  secretAccessKey: process.env.S3_TEST_SECRET_ACCESS_KEY ?? "",
  forcePathStyle: true,
  prefix: "tests",
};

async function makeS3(): Promise<Storage> {
  const client = new S3Client({
    endpoint: s3cfg.endpoint,
    region: s3cfg.region,
    forcePathStyle: true,
    credentials: { accessKeyId: s3cfg.accessKeyId, secretAccessKey: s3cfg.secretAccessKey },
  });
  try {
    await client.send(new HeadBucketCommand({ Bucket: s3cfg.bucket }));
  } catch {
    await client.send(new CreateBucketCommand({ Bucket: s3cfg.bucket }));
  }
  return new S3Storage(s3cfg);
}
suite("s3 storage", makeS3, endpoint ? undefined : "S3_TEST_ENDPOINT is not set");
