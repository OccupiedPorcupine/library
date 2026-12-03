import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { buildApp } from "../src/app.js";
import { Annotations } from "../src/annotations.js";
import { epub, signIn, testConfig } from "./helpers.js";

// Offline sync (#13): ids chosen by the device, last-changed times, tombstones, and "everything since".
async function withBook() {
  const { app, library, db } = await buildApp(testConfig(), { logger: false, background: false });
  await signIn(app);
  const { book } = await library.addBook("Notes.epub", await epub("Notes", "Someone"));
  return { app, db, id: book.id };
}
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

test("a device can choose the id, and sending the same item twice is harmless", async () => {
  const { app, id } = await withBook();
  try {
    const body = { id: "device-made-0001", kind: "highlight", locator: "page:2", text: "x", at: iso(60_000) };
    const a = await app.inject({ method: "POST", url: `/api/books/${id}/annotations`, payload: body });
    assert.equal(a.statusCode, 201);
    assert.equal(a.json().id, "device-made-0001");
    assert.equal(a.json().createdAt, body.at);
    const again = await app.inject({ method: "POST", url: `/api/books/${id}/annotations`, payload: { ...body, note: "ignored" } });
    assert.equal(again.json().note, null);
    assert.equal((await app.inject({ url: `/api/books/${id}/annotations` })).json().length, 1);
    // An id that is not an id is replaced by the server's own.
    const bad = await app.inject({ method: "POST", url: `/api/books/${id}/annotations`, payload: { id: "../x", kind: "bookmark", locator: "page:1" } });
    assert.notEqual(bad.json().id, "../x");
  } finally {
    await app.close();
  }
});

test("the newest edit wins, whatever order they arrive in; a future clock is capped", async () => {
  const { app, id } = await withBook();
  try {
    const made = (await app.inject({ method: "POST", url: `/api/books/${id}/annotations`, payload: { kind: "highlight", locator: "page:1", at: iso(100_000) } })).json();
    const patch = (note: string, at: string) => app.inject({ method: "PATCH", url: `/api/annotations/${made.id}`, payload: { note, at } });
    assert.equal((await patch("newer", iso(10_000))).json().note, "newer");
    // The older edit arrives late (it was made offline): ignored, the stored version comes back.
    assert.equal((await patch("older", iso(50_000))).json().note, "newer");
    // A clock far in the future counts as now, so a later honest edit can still win.
    const far = new Date(Date.now() + 10 * 86_400_000).toISOString();
    assert.ok((await patch("future", far)).json().updatedAt <= new Date().toISOString());
    assert.equal((await patch("after", new Date().toISOString())).json().note, "after");
  } finally {
    await app.close();
  }
});

test("deleting leaves a tombstone that a catch-up pull returns; the plain list and search no longer show it", async () => {
  const { app, id } = await withBook();
  try {
    const made = (await app.inject({ method: "POST", url: `/api/books/${id}/annotations`, payload: { kind: "highlight", locator: "page:1", text: "findable words" } })).json();
    const before = new Date(Date.parse(made.changedAt) - 1).toISOString();
    assert.equal((await app.inject({ url: `/api/notes?q=findable` })).json().notes.length, 1);
    assert.equal((await app.inject({ method: "DELETE", url: `/api/annotations/${made.id}?at=${encodeURIComponent(iso(1000))}` })).statusCode, 204);
    assert.deepEqual((await app.inject({ url: `/api/books/${id}/annotations` })).json(), []);
    const pulled = (await app.inject({ url: `/api/books/${id}/annotations?since=${encodeURIComponent(before)}` })).json();
    assert.equal(pulled.length, 1);
    assert.ok(pulled[0].deletedAt);
    // Deleting twice is fine; editing a deleted item is a 404 (a queued edit is then dropped).
    assert.equal((await app.inject({ method: "DELETE", url: `/api/annotations/${made.id}` })).statusCode, 204);
    assert.equal((await app.inject({ method: "PATCH", url: `/api/annotations/${made.id}`, payload: { note: "x" } })).statusCode, 404);
    assert.equal((await app.inject({ url: `/api/notes?q=findable` })).json().notes.length, 0);
    assert.equal((await app.inject({ url: `/api/notes` })).json().notes.length, 0);
  } finally {
    await app.close();
  }
});

test("a change sent late is still found by a device that pulled in between (pull by stored time, not edit time)", async () => {
  const { app, id } = await withBook();
  try {
    const made = (await app.inject({ method: "POST", url: `/api/books/${id}/annotations`, payload: { kind: "highlight", locator: "page:1", at: iso(500_000) } })).json();
    const cursor = new Date().toISOString(); // another device pulled now
    await new Promise((r) => setTimeout(r, 5));
    // An offline edit made long before the pull arrives after it.
    await app.inject({ method: "PATCH", url: `/api/annotations/${made.id}`, payload: { note: "made offline", at: iso(400_000) } });
    const pulled = (await app.inject({ url: `/api/books/${id}/annotations?since=${encodeURIComponent(cursor)}` })).json();
    assert.equal(pulled.length, 1);
    assert.equal(pulled[0].note, "made offline");
    assert.equal((await app.inject({ url: `/api/books/${id}/annotations?since=nonsense` })).statusCode, 400);
  } finally {
    await app.close();
  }
});

test("the migration only adds: a table from before keeps its rows and gains the new columns", () => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE books (id TEXT PRIMARY KEY);
    CREATE TABLE annotations (id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE, kind TEXT NOT NULL, locator TEXT NOT NULL,
      page INTEGER, rects TEXT NOT NULL DEFAULT '[]', text TEXT, note TEXT, color TEXT, label TEXT, fraction REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO books VALUES ('b1');
    INSERT INTO annotations (id, book_id, kind, locator, created_at, updated_at) VALUES ('old-one-1', 'b1', 'bookmark', 'page:1', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z');`);
  const notes = new Annotations(db as never);
  const [a] = notes.list("b1");
  assert.equal(a!.id, "old-one-1");
  assert.equal(a!.changedAt, "2026-01-02T00:00:00.000Z");
  assert.equal(a!.deletedAt, null);
  // Starting again on the migrated file is a no-op.
  new Annotations(db as never);
  assert.equal(notes.list("b1").length, 1);
});
