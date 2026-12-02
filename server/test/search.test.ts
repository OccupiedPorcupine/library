import assert from "node:assert/strict";
import test from "node:test";
import { buildApp } from "../src/app.js";
import { epub, signIn, testConfig } from "./helpers.js";

async function setup() {
  const { app, library, db } = await buildApp(testConfig(), { logger: false, background: false });
  await signIn(app);
  const add = async (title: string, author: string, extra = "") => (await library.addBook(`${title}.epub`, await epub(title, author, extra))).book.id;
  const ids = {
    dune: await add("Dune", "Frank Herbert", "<dc:description>A desert planet and spice.</dc:description>"),
    emma: await add("Emma", "Jane Austen"),
    pride: await add("Pride and Prejudice", "Jane Austen"),
  };
  return { app, library, db, ids };
}

const search = async (app: Awaited<ReturnType<typeof setup>>["app"], qs: string) =>
  (await app.inject({ url: `/api/search?${qs}` })).json() as { books: { id: string; title: string }[]; notes: { annotation: { id: string; note: string | null }; book: { id: string } }[] };

test("library search: prefix, ranking, filters and staying in sync", async () => {
  const { app, library, ids } = await setup();
  try {
    assert.deepEqual((await search(app, "q=du")).books.map((b) => b.title), ["Dune"]);
    assert.deepEqual((await search(app, "q=jane")).books.map((b) => b.id).sort(), [ids.emma, ids.pride].sort());
    assert.deepEqual((await search(app, "q=pri%20prej")).books.map((b) => b.id), [ids.pride]);
    assert.deepEqual((await search(app, "q=spice")).books.map((b) => b.id), [ids.dune], "description is indexed");
    assert.equal((await search(app, "q=zzz")).books.length, 0);
    assert.equal((await search(app, "q=%22%20*")).books.length, 0, "punctuation only matches nothing");
    // A title hit outranks a description hit.
    await app.inject({ method: "PATCH", url: `/api/books/${ids.emma}/metadata`, payload: { description: "Not about desert at all" } });
    assert.deepEqual((await search(app, "q=desert")).books.length, 2);

    // Tags and shelves are searchable, and follow edits.
    await app.inject({ method: "POST", url: `/api/books/${ids.dune}/tags`, payload: { name: "Sci-fi classics" } });
    assert.deepEqual((await search(app, "q=classics")).books.map((b) => b.id), [ids.dune]);
    const shelf = (await app.inject({ method: "POST", url: "/api/shelves", payload: { name: "Cosy reads" } })).json();
    await app.inject({ method: "POST", url: "/api/books/move", payload: { bookIds: [ids.emma], to: shelf.id } });
    assert.deepEqual((await search(app, "q=cosy")).books.map((b) => b.id), [ids.emma]);
    await app.inject({ method: "PATCH", url: `/api/shelves/${shelf.id}`, payload: { name: "Winter" } });
    assert.equal((await search(app, "q=cosy")).books.length, 0);
    assert.deepEqual((await search(app, "q=winter")).books.map((b) => b.id), [ids.emma]);
    await app.inject({ method: "DELETE", url: `/api/books/${ids.dune}/tags/Sci-fi%20classics` });
    assert.equal((await search(app, "q=classics")).books.length, 0);
    await app.inject({ method: "PATCH", url: `/api/books/${ids.pride}/metadata`, payload: { title: "Persuasion" } });
    assert.deepEqual((await search(app, "q=persuas")).books.map((b) => b.id), [ids.pride]);
    await library.deleteBook(ids.pride);
    assert.equal((await search(app, "q=persuas")).books.length, 0);

    // Filters.
    library.setProgress(ids.dune, 0.5);
    assert.deepEqual((await search(app, "status=reading")).books.map((b) => b.id), [ids.dune]);
    assert.deepEqual((await search(app, "status=unread")).books.map((b) => b.id), [ids.emma]);
    assert.equal((await search(app, "status=finished")).books.length, 0);
    assert.equal((await search(app, "format=pdf")).books.length, 0);
    assert.equal((await search(app, "format=epub")).books.length, 2);
    assert.equal((await search(app, "q=jane&status=reading")).books.length, 0);
  } finally {
    await app.close();
  }
});

test("notes search and the all-notes list", async () => {
  const { app, ids } = await setup();
  try {
    const mk = async (book: string, text: string, note: string | null, color: string, fraction = 0.5) =>
      (await app.inject({ method: "POST", url: `/api/books/${book}/annotations`, payload: { kind: "highlight", locator: `cfi-${text}`, text, note, color, fraction } })).json();
    const a = await mk(ids.dune, "Fear is the mind-killer", "litany against fear", "yellow");
    await mk(ids.dune, "The spice must flow", null, "blue", 0.2);
    await mk(ids.emma, "Vanity working on a weak head", "so true", "yellow");
    await app.inject({ method: "POST", url: `/api/books/${ids.emma}/annotations`, payload: { kind: "bookmark", locator: "x", label: "vanity bookmark" } });

    const hits = await search(app, "q=mind");
    assert.equal(hits.notes.length, 1);
    assert.equal(hits.notes[0]!.book.id, ids.dune);
    assert.equal(hits.notes[0]!.annotation.id, a.id);
    assert.equal((await search(app, "q=litany")).notes.length, 1, "notes are searched too");
    assert.equal((await search(app, "q=vanity")).notes.length, 1, "bookmarks are not");

    // Edits re-index.
    await app.inject({ method: "PATCH", url: `/api/annotations/${a.id}`, payload: { note: "dune's famous prayer" } });
    assert.equal((await search(app, "q=litany")).notes.length, 0);
    assert.equal((await search(app, "q=prayer")).notes.length, 1);

    type Notes = { notes: { annotation: { id: string; color: string }; book: { id: string; title: string } }[] };
    const all = (await app.inject({ url: "/api/notes" })).json() as Notes;
    assert.equal(all.notes.length, 3);
    assert.deepEqual(all.notes.map((n) => n.book.title), ["Dune", "Dune", "Emma"], "grouped by book, in reading order");
    assert.equal(((await app.inject({ url: "/api/notes?color=blue" })).json() as Notes).notes.length, 1);
    assert.equal(((await app.inject({ url: `/api/notes?book=${ids.emma}` })).json() as Notes).notes.length, 1);
    assert.equal(((await app.inject({ url: "/api/notes?q=spice&color=yellow" })).json() as Notes).notes.length, 0);

    await app.inject({ method: "DELETE", url: `/api/annotations/${a.id}` });
    assert.equal((await search(app, "q=prayer")).notes.length, 0);
    // Deleting a book removes its notes from the index.
    await app.inject({ method: "DELETE", url: `/api/books/${ids.emma}` });
    assert.equal((await search(app, "q=vanity")).notes.length, 0);
    assert.equal(((await app.inject({ url: "/api/notes" })).json() as Notes).notes.length, 1);
    assert.equal((await app.inject({ url: "/api/search?q=x", headers: { cookie: "" } })).statusCode, 401);
  } finally {
    await app.close();
  }
});
