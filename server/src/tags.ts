import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Db } from "./db.js";
import { HttpError } from "./library.js";

/** Tags: a lighter grouping than shelves. Names are unique ignoring case; the first spelling is kept. */
export interface TagDto {
  id: string;
  name: string;
  count: number;
}

const clean = (name: unknown): string => {
  const n = String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
  if (!n) throw new HttpError(400, "Tag name is empty");
  return n;
};

export function listTags(db: Db): TagDto[] {
  return db
    .prepare(
      `SELECT t.id, t.name, COUNT(bt.book_id) AS count FROM tags t
       LEFT JOIN book_tags bt ON bt.tag_id = t.id GROUP BY t.id ORDER BY t.name COLLATE NOCASE`,
    )
    .all() as TagDto[];
}

export function tagsOfBook(db: Db, bookId: string): string[] {
  return (
    db
      .prepare("SELECT t.name FROM tags t JOIN book_tags bt ON bt.tag_id = t.id WHERE bt.book_id = ? ORDER BY t.name COLLATE NOCASE")
      .all(bookId) as { name: string }[]
  ).map((r) => r.name);
}

/** Tag names for every book, in one query (for the library overview). */
export function tagsByBook(db: Db): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const rows = db
    .prepare("SELECT bt.book_id, t.name FROM book_tags bt JOIN tags t ON t.id = bt.tag_id ORDER BY t.name COLLATE NOCASE")
    .all() as { book_id: string; name: string }[];
  for (const r of rows) {
    const list = map.get(r.book_id) ?? [];
    list.push(r.name);
    map.set(r.book_id, list);
  }
  return map;
}

function tagId(db: Db, name: string): string {
  const row = db.prepare("SELECT id FROM tags WHERE name = ? COLLATE NOCASE").get(name) as { id: string } | undefined;
  if (row) return row.id;
  const id = crypto.randomUUID();
  db.prepare("INSERT INTO tags (id, name) VALUES (?, ?)").run(id, name);
  return id;
}

/** Adds and/or removes tags on many books at once. Tags left with no books are deleted. */
export function changeTags(db: Db, bookIds: string[], add: string[], remove: string[]): void {
  const exists = db.prepare("SELECT 1 FROM books WHERE id = ?");
  for (const id of bookIds) if (!exists.get(id)) throw new HttpError(404, "Book not found");
  const adds = add.map(clean);
  const removes = remove.map(clean);
  db.transaction(() => {
    const ins = db.prepare("INSERT OR IGNORE INTO book_tags (book_id, tag_id) VALUES (?, ?)");
    for (const name of adds) {
      const tid = tagId(db, name);
      for (const id of bookIds) ins.run(id, tid);
    }
    const del = db.prepare("DELETE FROM book_tags WHERE book_id = ? AND tag_id = (SELECT id FROM tags WHERE name = ? COLLATE NOCASE)");
    for (const name of removes) for (const id of bookIds) del.run(id, name);
    db.prepare("DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM book_tags)").run();
  })();
}

const names = { type: "array", items: { type: "string" }, maxItems: 50 } as const;

export function registerTagRoutes(app: FastifyInstance, db: Db) {
  app.get("/api/tags", async () => listTags(db));

  // Bulk: add and/or remove tags on many books.
  app.post<{ Body: { bookIds: string[]; add?: string[]; remove?: string[] } }>(
    "/api/books/tags",
    {
      schema: {
        body: {
          type: "object",
          required: ["bookIds"],
          properties: { bookIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 500 }, add: names, remove: names },
        },
      },
    },
    async (req) => {
      changeTags(db, req.body.bookIds, req.body.add ?? [], req.body.remove ?? []);
      return { ok: true };
    },
  );

  app.post<{ Params: { id: string }; Body: { name: string } }>(
    "/api/books/:id/tags",
    { schema: { body: { type: "object", required: ["name"], properties: { name: { type: "string", minLength: 1 } } } } },
    async (req, reply) => {
      changeTags(db, [req.params.id], [req.body.name], []);
      return reply.status(201).send({ tags: tagsOfBook(db, req.params.id) });
    },
  );

  app.delete<{ Params: { id: string; name: string } }>("/api/books/:id/tags/:name", async (req) => {
    changeTags(db, [req.params.id], [], [req.params.name]);
    return { tags: tagsOfBook(db, req.params.id) };
  });
}
