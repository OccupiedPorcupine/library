import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb } from "../src/db.js";
import { Library } from "../src/library.js";
import { LocalStorage } from "../src/storage/local.js";
import { epub, testConfig } from "./helpers.js";

/** Open Library finds nothing; Google Books answers 429 for the first `limited` calls, then a match. */
function fakeFetch(limited: number) {
  const google: string[] = [];
  const f = (async (input: string | URL | Request) => {
    const u = new URL(String(input instanceof Request ? input.url : input));
    if (u.host === "openlibrary.org") return new Response(JSON.stringify({ docs: [] }), { headers: { "content-type": "application/json" } });
    if (u.host === "www.googleapis.com") {
      google.push(u.href);
      if (google.length <= limited) return new Response("slow down", { status: 429 });
      return new Response(JSON.stringify({ items: [{ volumeInfo: { title: "Piranesi", authors: ["Susanna Clarke"], description: "A blurb" } }] }), {
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { f, google };
}

function setup(limited: number, key?: string) {
  const cfg = testConfig();
  const db = openDb(cfg.dbPath);
  const logs: string[] = [];
  const { f, google } = fakeFetch(limited);
  const library = new Library(db, new LocalStorage(cfg.storage.localPath), {
    online: true,
    onlineOptions: { fetch: f, googleBooksKey: key },
    googleRetryMs: 20,
    log: (m) => logs.push(m),
  });
  return { db, library, logs, google };
}

const waitFor = async (cond: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
};
const flag = (db: ReturnType<typeof openDb>, id: string) => (db.prepare("SELECT google_retry AS g FROM books WHERE id = ?").get(id) as { g: number }).g;

test("a Google Books 429 is logged with its status, remembered, and retried with backoff until it works", async () => {
  const { db, library, logs, google } = setup(2);
  try {
    // addBook with background on queues the normal lookup, which meets the first 429.
    const { book } = await library.addBook("piranesi.epub", await epub("Piranesi", "Susanna Clarke"));
    await waitFor(() => google.length >= 1);
    assert.ok(logs.some((l) => l.includes("source=googlebooks") && l.includes("status=429") && l.includes(book.id)), logs.join("\n"));
    assert.ok(!logs.some((l) => l.includes("source=openlibrary")), "Open Library did not fail");

    // The retry hits 429 again, backs off, and the next one succeeds and clears the mark.
    await waitFor(() => google.length >= 3 && flag(db, book.id) === 0);
    assert.equal(library.getDetail(book.id).description, "A blurb");
  } finally {
    library.close();
    db.close();
  }
});

test("without a 429 nothing is marked for retry", async () => {
  const { db, library, google } = setup(0);
  try {
    const { book } = await library.addBook("piranesi.epub", await epub("Piranesi", "Susanna Clarke"));
    await waitFor(() => google.length >= 1 && library.getDetail(book.id).description === "A blurb");
    assert.equal(flag(db, book.id), 0);
  } finally {
    library.close();
    db.close();
  }
});

test("at startup, books marked for retry are looked up again when a key is set, and left alone without one", async () => {
  for (const key of [undefined, "test-key"]) {
    const { db, library, google } = setup(0, key);
    try {
      const { book } = await library.addBook("piranesi.epub", await epub("Piranesi", "Susanna Clarke"));
      await waitFor(() => library.getDetail(book.id).description === "A blurb");
      const before = google.length;
      db.prepare("UPDATE books SET google_retry = 1, description = NULL WHERE id = ?").run(book.id);
      await library.resumeQueue();
      if (key) {
        await waitFor(() => flag(db, book.id) === 0 && google.length > before);
        assert.ok(google.some((u) => u.includes("key=test-key")));
      } else {
        await new Promise((r) => setTimeout(r, 300));
        assert.equal(flag(db, book.id), 1, "no key: not retried at startup");
        assert.equal(google.length, before);
      }
    } finally {
      library.close();
      db.close();
    }
  }
});
