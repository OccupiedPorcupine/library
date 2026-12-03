import assert from "node:assert/strict";
import test from "node:test";
import { hasRoom, isStale } from "../../web/src/lib/deviceBooks.ts";
import { deviceFileName, etagKey } from "../../web/src/lib/deviceFiles.ts";

const MB = 1024 * 1024;

test("space check leaves headroom, and goes ahead when the browser can't say", () => {
  assert.equal(hasRoom(100 * MB, { usage: 0, quota: 1000 * MB }), true);
  assert.equal(hasRoom(100 * MB, { usage: 900 * MB, quota: 1000 * MB }), false);
  assert.equal(hasRoom(100 * MB, { usage: 800 * MB, quota: 1000 * MB }), true);
  // Exactly the book is not enough: headroom is kept free as well.
  assert.equal(hasRoom(100 * MB, { usage: 900 * MB - 1, quota: 1000 * MB }), false);
  assert.equal(hasRoom(100 * MB, undefined), true);
  assert.equal(hasRoom(100 * MB, {}), true);
});

test("a copy is stale only when the server's ETag differs", () => {
  const have = { etag: '"a-1"', length: 10, file: "x.bin" };
  assert.equal(isStale(have, '"a-1"'), false);
  assert.equal(isStale(have, '"a-2"'), true);
  assert.equal(isStale(have, undefined), false);
  assert.equal(isStale(undefined, '"a-2"'), false);
});

test("file names differ per version and are safe", () => {
  assert.notEqual(etagKey('"a-1"'), etagKey('"a-2"'));
  assert.equal(etagKey('"a-1"'), etagKey('"a-1"'));
  const name = deviceFileName("../weird id/1", '"a-1"');
  assert.match(name, /^[\w-]+\.bin$/);
});
