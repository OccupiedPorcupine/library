import type { FastifyInstance, FastifyRequest } from "fastify";
import JSZip from "jszip";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { HttpError } from "./library.js";
import { NotesAutoExport } from "./notesAutoExport.js";
import { attachment, collectNotes, safeFileName, toJson, toMarkdown, uniqueFileNames } from "./notesExport.js";

declare module "fastify" {
  interface FastifyInstance {
    /** The EXPORT_DIR writer (#17), when one is set up. */
    notesAutoExport?: NotesAutoExport;
  }
}

/**
 * Requests after which the exported notes may differ: annotations, a book's title, authors or tags, its printed
 * page numbers, or the book being deleted.
 */
const CHANGES = new Set([
  "POST /api/books/:id/annotations",
  "PATCH /api/annotations/:id",
  "DELETE /api/annotations/:id",
  "PATCH /api/books/:id/metadata",
  "POST /api/books/:id/metadata/refresh",
  "DELETE /api/books/:id",
  "POST /api/books/tags",
  "POST /api/books/:id/tags",
  "DELETE /api/books/:id/tags/:name",
  "PUT /api/books/:id/page-labels",
  "DELETE /api/books/:id/page-labels",
]);

/**
 * Notes export (#17).
 *
 * `GET /api/notes/export?format=md|json[&book=<id>]`
 * - one book: its notes as a `.md` file or a `.json` file;
 * - all books, Markdown: a zip with one `.md` per book (the same files EXPORT_DIR keeps), since Obsidian treats
 *   each file as a note with its own frontmatter and the zip unpacks straight into a vault;
 * - all books, JSON: one file.
 *
 * Like every /api route it needs a session (the gate in auth.ts). Annotations belong to the library, not to a
 * user, so a signed-in user exports what the notes routes show them.
 */
export function registerNotesExport(app: FastifyInstance, db: Db, config: Config) {
  const base = (req: FastifyRequest) => config.publicUrl ?? `${req.protocol}://${req.host}`;

  app.get<{ Querystring: { format?: string; book?: string } }>("/api/notes/export", async (req, reply) => {
    const format = req.query.format ?? "md";
    if (format !== "md" && format !== "json") throw new HttpError(400, "format must be md or json");
    const bookId = req.query.book || undefined;
    const books = collectNotes(db, { bookId, base: base(req) });
    const now = new Date();
    const exportedAt = now.toISOString();
    const day = exportedAt.slice(0, 10);
    reply.header("Cache-Control", "no-store");
    if (format === "json") {
      const name = bookId ? `${safeFileName(books[0]!.book.title)}.json` : `library-notes-${day}.json`;
      reply.header("Content-Disposition", attachment(name)).type("application/json; charset=utf-8");
      return reply.send(JSON.stringify(toJson(books, exportedAt), null, 2));
    }
    if (bookId) {
      reply.header("Content-Disposition", attachment(`${safeFileName(books[0]!.book.title)}.md`)).type("text/markdown; charset=utf-8");
      return reply.send(toMarkdown(books[0]!, exportedAt));
    }
    const zip = new JSZip();
    const names = uniqueFileNames(books.map((b) => ({ id: b.book.id, title: b.book.title, addedAt: b.book.addedAt })));
    for (const b of books) zip.file(names.get(b.book.id)!, toMarkdown(b, exportedAt), { date: now });
    const data = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    reply.header("Content-Disposition", attachment(`library-notes-${day}.zip`)).type("application/zip");
    return reply.send(data);
  });

  if (!config.exportDir) return;
  const writer = new NotesAutoExport(db, config.exportDir, {
    publicUrl: config.publicUrl,
    log: (msg, err) => app.log.warn({ err }, msg),
  });
  app.decorate("notesAutoExport", writer);
  app.addHook("onResponse", async (req, reply) => {
    if (reply.statusCode < 400 && CHANGES.has(`${req.method} ${req.routeOptions?.url}`)) writer.poke();
  });
  app.addHook("onReady", async () => {
    if (!config.publicUrl) app.log.info("EXPORT_DIR is set without PUBLIC_URL: exported notes won't have links back to the app");
    void writer.run();
  });
  app.addHook("onClose", async () => writer.close());
}
