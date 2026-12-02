import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/app.js";
import { epub, signIn, testConfig } from "./helpers.js";

async function withBook() {
  const { app, library } = await buildApp(testConfig(), { logger: false, background: false });
  await signIn(app);
  const { book } = await library.addBook("Place.epub", await epub("Place", "Someone"));
  return { app, id: book.id };
}

const put = (app: Awaited<ReturnType<typeof withBook>>["app"], id: string, payload: object) =>
  app.inject({ method: "PUT", url: `/api/books/${id}/progress`, payload });

test("progress keeps the exact locator, the device and when it was saved", async () => {
  const { app, id } = await withBook();
  try {
    const res = await put(app, id, { progress: 0.4, locator: "epubcfi(/6/4!/4/2/1:0)", device: "iPhone" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().progress, 0.4);
    assert.ok(res.json().progressUpdatedAt, "has a timestamp");

    const detail = (await app.inject({ method: "GET", url: `/api/books/${id}` })).json();
    assert.equal(detail.locator, "epubcfi(/6/4!/4/2/1:0)");
    assert.equal(detail.progressDevice, "iPhone");
    assert.equal(detail.progressUpdatedAt, res.json().progressUpdatedAt);

    const pdf = await put(app, id, { progress: 0.5, locator: "page:12", device: "Mac" });
    assert.equal((await app.inject({ method: "GET", url: `/api/books/${id}` })).json().locator, "page:12");
    assert.equal(pdf.json().progress, 0.5);
  } finally {
    await app.close();
  }
});

test("a write without a locator clears the old one, an old client can't leave a stale spot behind", async () => {
  const { app, id } = await withBook();
  try {
    await put(app, id, { progress: 0.2, locator: "page:3", device: "Mac" });
    await put(app, id, { progress: 0.6 });
    const detail = (await app.inject({ method: "GET", url: `/api/books/${id}` })).json();
    assert.equal(detail.progress, 0.6);
    assert.equal(detail.locator, null);
    assert.equal(detail.progressDevice, null);
  } finally {
    await app.close();
  }
});

test("the most recent write wins: a late, older write is ignored", async () => {
  const { app, id } = await withBook();
  try {
    const t1 = new Date(Date.now() - 60_000).toISOString();
    const t2 = new Date(Date.now() - 30_000).toISOString();
    await put(app, id, { progress: 0.5, locator: "page:5", device: "Mac", at: t2 });
    const stale = await put(app, id, { progress: 0.1, locator: "page:1", device: "iPhone", at: t1 });
    assert.equal(stale.statusCode, 200);
    assert.equal(stale.json().progress, 0.5, "the older write didn't replace the newer one");
    const detail = (await app.inject({ method: "GET", url: `/api/books/${id}` })).json();
    assert.equal(detail.locator, "page:5");
    assert.equal(detail.progressDevice, "Mac");

    const later = await put(app, id, { progress: 0.7, locator: "page:7", device: "iPhone", at: new Date(Date.now() - 1000).toISOString() });
    assert.equal(later.json().progress, 0.7, "a newer write replaces it");
  } finally {
    await app.close();
  }
});

test("a client clock in the future can't win for ever", async () => {
  const { app, id } = await withBook();
  try {
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const res = await put(app, id, { progress: 0.3, locator: "page:3", device: "Mac", at: future });
    assert.ok(Date.parse(res.json().progressUpdatedAt) <= Date.now() + 1000, "capped at the server's clock");
    const next = await put(app, id, { progress: 0.4, locator: "page:4", device: "iPhone" });
    assert.equal(next.json().progress, 0.4);
  } finally {
    await app.close();
  }
});

test("finishing and un-reading a book", async () => {
  const { app, id } = await withBook();
  try {
    await put(app, id, { progress: 0.8, locator: "page:80", device: "Mac" });
    const done = await app.inject({ method: "PUT", url: `/api/books/${id}/finished`, payload: { finished: true, device: "Mac" } });
    assert.equal(done.json().progress, 1);
    assert.ok(done.json().finishedAt, "has a finished date");
    const detail = (await app.inject({ method: "GET", url: `/api/books/${id}` })).json();
    assert.equal(detail.locator, "page:80", "finishing keeps the position");

    const again = await app.inject({ method: "PUT", url: `/api/books/${id}/finished`, payload: { finished: true } });
    assert.equal(again.json().finishedAt, done.json().finishedAt, "the finished date is kept");

    const unread = await app.inject({ method: "PUT", url: `/api/books/${id}/finished`, payload: { finished: false } });
    assert.equal(unread.json().progress, 0);
    assert.equal(unread.json().finishedAt, null);
    assert.equal((await app.inject({ method: "GET", url: `/api/books/${id}` })).json().locator, null);

    const missing = await app.inject({ method: "PUT", url: `/api/books/nope/finished`, payload: { finished: true } });
    assert.equal(missing.statusCode, 404);
  } finally {
    await app.close();
  }
});

test("reaching the end marks a book finished, going back un-finishes it", async () => {
  const { app, id } = await withBook();
  try {
    assert.ok((await put(app, id, { progress: 1, locator: "page:9" })).json().finishedAt);
    assert.equal((await put(app, id, { progress: 0.9, locator: "page:8" })).json().finishedAt, null);
  } finally {
    await app.close();
  }
});
