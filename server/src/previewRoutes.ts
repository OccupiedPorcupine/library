import fs from "node:fs";
import type { FastifyInstance } from "fastify";
import { HttpError, type Library } from "./library.js";
import { hasPdftoppm, isPreviewWidth, type PreviewService } from "./previews.js";

/** How long a request waits for a page that is not rendered yet before telling the client to retry. */
const RENDER_WAIT_MS = 10_000;

/** Page previews (#72): GET /api/books/:id/pages/:n.webp?w=160|1200. Behind the login like the rest of /api. */
export function registerPreviewRoutes(app: FastifyInstance, library: Library, previews: PreviewService) {
  app.get<{ Params: { id: string; name: string }; Querystring: { w?: string } }>("/api/books/:id/pages/:name", async (req, reply) => {
    const book = library.getBook(req.params.id);
    const m = /^(\d{1,6})\.webp$/.exec(req.params.name);
    if (book.format !== "pdf" || !m) throw new HttpError(404, "No such page");
    const page = Number(m[1]);
    const w = Number(req.query.w ?? 1200);
    if (!isPreviewWidth(w)) throw new HttpError(400, "w must be 160 or 1200");
    if (page < 1 || (book.page_count && page > book.page_count)) throw new HttpError(404, "Page out of range");

    const etag = `"${book.file_hash}-${book.file_version}-p${page}-w${w}"`;
    reply.header("ETag", etag).header("Cache-Control", "private, max-age=31536000, immutable");
    const inm = req.headers["if-none-match"];
    if (inm?.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) {
      void previews.touch(book.id).catch(() => {});
      return reply.status(304).send();
    }
    if (!(await hasPdftoppm())) throw new HttpError(404, "Page previews are not available (pdftoppm is not installed)");

    // Render now if needed, but don't hold the request open forever: the render carries on and the retry finds it.
    let timer: NodeJS.Timeout | undefined;
    const file = await Promise.race([
      previews.ensure(book, page, w),
      new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), RENDER_WAIT_MS))),
    ]).finally(() => clearTimeout(timer));
    if (file === "timeout") {
      reply.removeHeader("Cache-Control").removeHeader("ETag");
      return reply.status(503).header("Retry-After", "2").send({ error: "Still rendering" });
    }
    if (!file) throw new HttpError(404, "Page out of range");

    // Warm the neighbours (the reader will want them next) without delaying this response.
    const near = [page + 1, page - 1, page + 2].filter((p) => p >= 1 && (!book.page_count || p <= book.page_count));
    previews.prefetch(book, near, w);
    const stat = await fs.promises.stat(file);
    return reply.header("Content-Type", "image/webp").header("Content-Length", stat.size).send(fs.createReadStream(file));
  });
}
