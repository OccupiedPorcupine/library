import assert from "node:assert/strict";
import test from "node:test";
import { buildApp } from "../src/app.js";
import { epub, signIn, testConfig } from "./helpers.js";

async function setup() {
  const { app, library, db } = await buildApp(testConfig(), { logger: false, background: false });
  await signIn(app);
  const ids: string[] = [];
  for (const t of ["Alpha", "Bravo", "Charlie", "Delta"]) ids.push((await library.addBook(`${t}.epub`, await epub(t, "Writer"))).book.id);
  return { app, library, db, ids };
}

test("tags: add, remove, list with counts, bulk, case-insensitive", async () => {
  const { app, ids } = await setup();
  try {
    let r = await app.inject({ method: "POST", url: `/api/books/${ids[0]}/tags`, payload: { name: "  Sci-Fi " } });
    assert.equal(r.statusCode, 201);
    assert.deepEqual(r.json().tags, ["Sci-Fi"]);
    // Same tag in another case is the same tag.
    r = await app.inject({ method: "POST", url: "/api/books/tags", payload: { bookIds: [ids[1], ids[2]], add: ["sci-fi", "to read"] } });
    assert.equal(r.statusCode, 200);
    const tags = (await app.inject({ url: "/api/tags" })).json() as { name: string; count: number }[];
    assert.deepEqual(tags.map((t) => [t.name, t.count]), [["Sci-Fi", 3], ["to read", 2]]);

    const detail = (await app.inject({ url: `/api/books/${ids[1]}` })).json();
    assert.deepEqual(detail.tags, ["Sci-Fi", "to read"]);
    const overview = (await app.inject({ url: "/api/library" })).json();
    const inOverview = overview.unshelved.find((b: { id: string }) => b.id === ids[0]);
    assert.deepEqual(inOverview.tags, ["Sci-Fi"]);

    r = await app.inject({ method: "DELETE", url: `/api/books/${ids[1]}/tags/${encodeURIComponent("to read")}` });
    assert.deepEqual(r.json().tags, ["Sci-Fi"]);
    // A tag nobody has any more disappears.
    await app.inject({ method: "POST", url: "/api/books/tags", payload: { bookIds: [ids[2]], remove: ["to read"] } });
    assert.deepEqual(((await app.inject({ url: "/api/tags" })).json() as { name: string }[]).map((t) => t.name), ["Sci-Fi"]);

    assert.equal((await app.inject({ method: "POST", url: `/api/books/${ids[0]}/tags`, payload: { name: "   " } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: "/api/books/tags", payload: { bookIds: ["nope"], add: ["x"] } })).statusCode, 404);
  } finally {
    await app.close();
  }
});

test("default shelves are computed: currently reading and recently added", async () => {
  const { app, library, db, ids } = await setup();
  try {
    library.setProgress(ids[0]!, 0.4);
    library.setProgress(ids[1]!, 1);
    db.prepare("UPDATE books SET added_at = ? WHERE id = ?").run(new Date(Date.now() - 45 * 86400_000).toISOString(), ids[2]);
    const ov = (await app.inject({ url: "/api/library" })).json();
    const byId = Object.fromEntries(ov.virtualShelves.map((s: { id: string; books: { id: string }[] }) => [s.id, s.books.map((b) => b.id)]));
    assert.deepEqual(byId["virtual:reading"], [ids[0]]);
    // Newest first, and the 45-day-old book is left out.
    assert.equal(byId["virtual:recent"].length, 3);
    assert.ok(!byId["virtual:recent"].includes(ids[2]));
    assert.deepEqual(ov.shelves, []);
  } finally {
    await app.close();
  }
});

test("manual order within a shelf: drop a book at a position", async () => {
  const { app, ids } = await setup();
  try {
    const shelf = (await app.inject({ method: "POST", url: "/api/shelves", payload: { name: "Mine" } })).json();
    await app.inject({ method: "POST", url: "/api/books/move", payload: { bookIds: ids, to: shelf.id } });
    const order = async () => (await app.inject({ url: "/api/library" })).json().shelves[0].books.map((b: { id: string }) => b.id);
    assert.deepEqual(await order(), ids);

    // Within the same shelf: Delta to the front.
    let r = await app.inject({ method: "POST", url: "/api/books/move", payload: { bookIds: [ids[3]], to: shelf.id, from: shelf.id, position: 0 } });
    assert.equal(r.statusCode, 200);
    assert.deepEqual(await order(), [ids[3], ids[0], ids[1], ids[2]]);
    // Alpha to index 2 among the others (Delta, Bravo, Alpha, Charlie).
    await app.inject({ method: "POST", url: "/api/books/move", payload: { bookIds: [ids[0]], to: shelf.id, from: shelf.id, position: 2 } });
    assert.deepEqual(await order(), [ids[3], ids[1], ids[0], ids[2]]);
    // Past the end is the end.
    await app.inject({ method: "POST", url: "/api/books/move", payload: { bookIds: [ids[3]], to: shelf.id, from: shelf.id, position: 99 } });
    assert.deepEqual(await order(), [ids[1], ids[0], ids[2], ids[3]]);

    // From another shelf, at a position.
    const other = (await app.inject({ method: "POST", url: "/api/shelves", payload: { name: "Other" } })).json();
    await app.inject({ method: "POST", url: "/api/books/move", payload: { bookIds: [ids[1]], to: other.id, from: shelf.id } });
    r = await app.inject({ method: "POST", url: "/api/books/move", payload: { bookIds: [ids[1]], to: shelf.id, from: other.id, position: 1 } });
    assert.deepEqual(await order(), [ids[0], ids[1], ids[2], ids[3]]);
  } finally {
    await app.close();
  }
});
