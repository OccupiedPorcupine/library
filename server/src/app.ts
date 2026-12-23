import multipart from "@fastify/multipart";
import type { ChatAction } from "./metadata/ai.js";
import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import fs from "node:fs";
import { pipeline } from "node:stream/promises";
import type { Config } from "./config.js";
import { registerAuth } from "./auth.js";
import { registerSecurity } from "./security.js";
import { registerCfAccess } from "./cfAccess.js";
import { registerSearchRoutes } from "./search.js";
import { registerTagRoutes } from "./tags.js";
import { registerAnnotationRoutes } from "./annotations.js";
import { registerEntryRoutes } from "./entries.js";
import { openDb } from "./db.js";
import { CONTENT_TYPES } from "./formats/index.js";
import { fileEtag, HttpError, Library, type MetadataPatch } from "./library.js";
import { createStorage, type Storage } from "./storage/index.js";
import { BookJobs } from "./jobs.js";
import { BOOK_STEPS } from "./jobSteps.js";
import { registerPreviewRoutes } from "./previewRoutes.js";
import { PreviewService, registerPreviewService } from "./previews.js";
import { registerLabelRoutes } from "./pageLabels.js";
import { registerPrefsRoutes } from "./prefs.js";
import { registerNotesExport } from "./notesExportRoutes.js";
import { startPeriodicScan, type PeriodicScan } from "./scanner.js";
import { startSyncer, type Syncer } from "./syncer.js";
import { registerStorageTiming, timedStorage } from "./storageTiming.js";
import { createConverter } from "./convert/converter.js";
import { Conversions, registerConversionRoutes } from "./convert/conversions.js";
import { readingCopy } from "./convert/readingCopy.js";

export async function buildApp(
  config: Config,
  opts: { storage?: Storage; logger?: boolean; fetch?: typeof fetch; background?: boolean } = {},
) {
  const app = Fastify({ logger: opts.logger ?? true, trustProxy: config.trustProxy });
  // Storage timing for experiment #74 (STORAGE_TIMING, off by default): wraps the storage and adds a Server-Timing header.
  const timing = config.storageTiming.header || config.storageTiming.log;
  const rawStorage = opts.storage ?? createStorage(config.storage);
  const storage = timing ? timedStorage(rawStorage) : rawStorage;
  if (timing) registerStorageTiming(app, config.storageTiming);
  await storage.check();
  const db = openDb(config.dbPath);
  // The per-book background job (#69): uploads run straight away, existing books are queued at startup.
  const jobs = new BookJobs(db, storage, BOOK_STEPS, {
    log: (msg, err) => (err ? app.log.warn({ err }, msg) : app.log.info(msg)),
  });
  // Page previews (#72): a size-capped cache of rendered PDF pages on local disk.
  const previews = new PreviewService(
    config.previews.dir,
    config.previews.maxBytes,
    async (book, to) => {
      await pipeline((await storage.get(book.file_key)).stream, fs.createWriteStream(to));
    },
    (msg, err) => (err ? app.log.warn({ err }, msg) : app.log.info(msg)),
  );
  registerPreviewService(db, previews);
  // Optional conversion to EPUB with Calibre (#15), a step of the same per-book job.
  const conversions = new Conversions(db, storage, jobs, createConverter(config.converter, opts.fetch), {
    onImport: config.converter.onImport,
    maxInputBytes: config.converter.maxInputBytes,
  });
  const library = new Library(db, storage, {
    converter: conversions.available,
    onBookDeleted: (id) => previews.deleteBook(id),
    onBookAdded: (id) => opts.background !== false && (conversions.noteAdded(id), jobs.enqueue(id)),
    online: config.metadataOnline,
    onlineOptions: { googleBooksKey: config.googleBooksApiKey, fetch: opts.fetch },
    ai: { ...config.openai, fetch: opts.fetch },
    aiAutoShelve: config.aiAutoShelve,
    background: opts.background,
    scanSettleMs: config.scanSettleMs,
    log: (msg, err) => app.log.warn({ err }, msg),
  });
  // Periodic scan for files put into storage without an upload (#3); off in tests and with SCAN_INTERVAL_MINUTES=0.
  let scanner: PeriodicScan | null = null;
  // Scans soon after every upload (#105); off with AUTO_SYNC=false.
  let syncer: Syncer | null = null;
  let unwatch: (() => void) | undefined;
  app.addHook("onClose", async () => {
    unwatch?.();
    const scanning = Promise.all([scanner?.stop(), syncer?.stop()]);
    await jobs.close();
    await previews.close();
    library.close();
    await scanning;
    db.close();
  });
  const scanLog = { info: (m: string) => app.log.info(m), warn: (m: string) => app.log.warn(m) };
  app.addHook("onReady", async () => {
    void library.resumeQueue().catch((e) => app.log.error(e));
    if (opts.background !== false) jobs.resume();
    if (opts.background !== false && config.scanIntervalMinutes > 0) {
      const intervalMs = config.scanIntervalMinutes * 60_000;
      scanner = startPeriodicScan(() => library.scan(), {
        intervalMs,
        // The first look shortly after startup, so files added while the server was down show up.
        firstDelayMs: Math.min(15_000, intervalMs),
        log: scanLog,
      });
    }
    if (opts.background !== false && config.autoSync) {
      syncer = startSyncer(() => library.scanAgain(), { delayMs: config.syncDelayMs, log: scanLog });
      unwatch = storage.watch?.(() => syncer?.poke());
    }
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    const status = err instanceof HttpError ? err.statusCode : (err.statusCode ?? 500);
    if (status >= 500) app.log.error(err);
    reply.status(status).send({ error: err.message });
  });

  await app.register(multipart, { limits: { fileSize: config.maxUploadBytes, files: 50 } });

  registerSecurity(app, config.webDist);
  registerCfAccess(app, config, opts.fetch);
  registerAuth(app, db, config);

  app.get("/api/health", async () => ({ ok: true, storage: storage.name }));

  app.get("/api/library", async () => library.overview());

  // Highlights, notes and bookmarks (#48).
  registerAnnotationRoutes(app, db);
  registerTagRoutes(app, db);
  registerSearchRoutes(app, db);
  registerEntryRoutes(app, library, storage);
  registerPreviewRoutes(app, library, previews);
  registerLabelRoutes(app, db);
  // Theme and other display settings, synced per user (#19).
  registerPrefsRoutes(app, db);
  // Export highlights as Markdown or JSON, and optionally keep them in a folder (#17).
  registerNotesExport(app, db, config);
  registerConversionRoutes(app, conversions, storage);

  app.post("/api/library/scan", async () => library.scan());

  // Upload one or more files. Optional ?shelf=<id> puts them straight onto a shelf.
  // Each file gets its own result. When every file is turned away (an unsupported or DRM-protected
  // book, #3) the response carries the first one's status (4xx) and message, so a one-file upload fails
  // plainly instead of looking like a success.
  app.post<{ Querystring: { shelf?: string } }>("/api/books", async (req, reply) => {
    const results: ({ file: string; error: string; status: number } | ({ file: string } & Awaited<ReturnType<Library["addBook"]>>))[] = [];
    for await (const part of req.files()) {
      const data = await part.toBuffer();
      try {
        results.push({ file: part.filename, ...(await library.addBook(part.filename, data, req.query.shelf)) });
      } catch (e) {
        const status = e instanceof HttpError ? e.statusCode : 500;
        if (status >= 500) req.log.error({ err: e }, `upload of ${part.filename} failed`);
        results.push({ file: part.filename, error: (e as Error).message, status });
      }
    }
    // Every upload is followed by a sync, which also picks up files put into storage meanwhile.
    if (results.some((r) => !("error" in r))) syncer?.poke();
    const first = results[0];
    if (first && "error" in first && results.every((r) => "error" in r)) return reply.status(first.status).send({ error: first.error, results });
    return { results };
  });

  app.get<{ Params: { id: string } }>("/api/books/:id", async (req) => {
    return library.getDetail(req.params.id);
  });

  // Manual edits; edited fields are never overwritten by online lookups.
  app.patch<{ Params: { id: string }; Body: MetadataPatch }>(
    "/api/books/:id/metadata",
    { schema: { body: { type: "object" } } },
    async (req) => library.updateMetadata(req.params.id, req.body),
  );

  // Look the book up on Open Library / Google Books now.
  // Runs the AI pass again first (when set up), so the online search uses its cleaned title.
  app.post<{ Params: { id: string } }>("/api/books/:id/metadata/refresh", async (req) => {
    await library.aiPass(req.params.id, true).catch((e: Error) => app.log.warn({ err: e }, "AI metadata failed"));
    return library.refreshMetadata(req.params.id);
  });

  // AI shelf sorting: places unshelved books and suggests new shelves.
  app.post("/api/library/sort", async () => library.sortBooks());

  app.post<{ Params: { id: string }; Body: { name?: string } }>("/api/shelf-suggestions/:id/accept", async (req, reply) =>
    reply.status(201).send(library.acceptSuggestion(req.params.id, req.body?.name)),
  );

  app.delete<{ Params: { id: string } }>("/api/shelf-suggestions/:id", async (req, reply) => {
    library.dismissSuggestion(req.params.id);
    reply.status(204).send();
  });

  // Replace the cover with an uploaded image.
  app.put<{ Params: { id: string } }>("/api/books/:id/cover", async (req) => {
    const part = await req.file();
    if (!part) throw new HttpError(400, "No image uploaded");
    return library.setUserCover(req.params.id, await part.toBuffer());
  });

  // Deletes the book and everything tied to it. The file goes only when the app made it (an upload); a file
  // put into the books folder by hand stays there, and scans leave it out from now on.
  app.delete<{ Params: { id: string } }>("/api/books/:id", async (req, reply) => {
    await library.deleteBook(req.params.id);
    reply.status(204).send();
  });

  // Streams the book file with HTTP range support (needed by pdf.js and for big files).
  // The ETag is the content hash of the original upload plus the file version, so it changes when the
  // file is rewritten (#69). "private" keeps shared caches (Cloudflare) from storing it: it's behind a login.
  app.get<{ Params: { id: string } }>("/api/books/:id/file", async (req, reply) => {
    // The converted EPUB when the book has one (#15).
    const book = readingCopy(library.getBook(req.params.id));
    const type = CONTENT_TYPES[book.format];
    const total = book.file_size;
    const etag = fileEtag(book);
    reply.header("ETag", etag);
    if (req.headers["if-none-match"]?.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) {
      return reply.status(304).header("Cache-Control", "private, max-age=31536000, immutable").send();
    }
    reply.header("Accept-Ranges", "bytes");
    reply.header("Content-Type", type);
    reply.header("Cache-Control", "private, max-age=31536000, immutable");
    reply.header("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(book.file_name)}`);
    // A range is only honoured if the client's copy is this version (If-Range); otherwise send it all.
    const ifRange = req.headers["if-range"];
    const m = ifRange && ifRange !== etag ? null : /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    if (m && (m[1] || m[2])) {
      let start = m[1] ? Number(m[1]) : total - Number(m[2]);
      let end = m[1] && m[2] ? Number(m[2]) : total - 1;
      start = Math.max(0, start);
      end = Math.min(end, total - 1);
      if (start > end) {
        reply.header("Content-Range", `bytes */${total}`);
        return reply.status(416).send();
      }
      const obj = await storage.get(book.file_key, { start, end });
      reply.status(206).header("Content-Range", `bytes ${start}-${end}/${total}`).header("Content-Length", end - start + 1);
      return reply.send(obj.stream);
    }
    const obj = await storage.get(book.file_key);
    reply.header("Content-Length", total);
    return reply.send(obj.stream);
  });

  app.get<{ Params: { id: string } }>("/api/books/:id/cover", async (req, reply) => {
    const book = library.getBook(req.params.id);
    if (!book.cover_key) throw new HttpError(404, "No cover");
    const obj = await storage.get(book.cover_key);
    const ext = book.cover_key.split(".").pop();
    reply.header("Content-Type", ext === "jpg" ? "image/jpeg" : `image/${ext}`);
    // URL carries ?v=updated_at, so it can be cached forever.
    reply.header("Cache-Control", "private, max-age=31536000, immutable");
    return reply.send(obj.stream);
  });

  // Reading position (#7): a fraction, plus where exactly (`locator`), from which device, and when the
  // client made the write. The latest write wins.
  app.put<{ Params: { id: string }; Body: { progress: number; locator?: string; device?: string; at?: string } }>(
    "/api/books/:id/progress",
    {
      schema: {
        body: {
          type: "object",
          required: ["progress"],
          properties: { progress: { type: "number" }, locator: { type: "string" }, device: { type: "string" }, at: { type: "string" } },
        },
      },
    },
    async (req) => library.setProgress(req.params.id, req.body.progress, req.body),
  );

  app.put<{ Params: { id: string }; Body: { finished: boolean; device?: string } }>(
    "/api/books/:id/finished",
    { schema: { body: { type: "object", required: ["finished"], properties: { finished: { type: "boolean" }, device: { type: "string" } } } } },
    async (req) => library.setFinished(req.params.id, req.body.finished, req.body.device),
  );

  app.put<{ Params: { id: string }; Body: { shelfIds: string[] } }>(
    "/api/books/:id/shelves",
    {
      schema: {
        body: {
          type: "object",
          required: ["shelfIds"],
          properties: { shelfIds: { type: "array", items: { type: "string" } } },
        },
      },
    },
    async (req) => {
      library.setBookShelves(req.params.id, req.body.shelfIds);
      return { ok: true };
    },
  );

  app.post<{ Body: { name: string } }>(
    "/api/shelves",
    { schema: { body: { type: "object", required: ["name"], properties: { name: { type: "string", minLength: 1 } } } } },
    async (req, reply) => reply.status(201).send(library.createShelf(req.body.name)),
  );

  app.patch<{ Params: { id: string }; Body: { name?: string; position?: number } }>("/api/shelves/:id", async (req) => {
    library.updateShelf(req.params.id, req.body ?? {});
    return { ok: true };
  });

  app.put<{ Body: { ids: string[] } }>(
    "/api/shelves/order",
    { schema: { body: { type: "object", required: ["ids"], properties: { ids: { type: "array", items: { type: "string" } } } } } },
    async (req) => {
      library.reorderShelves(req.body.ids);
      return { ok: true };
    },
  );

  // Move (or with no "from", add) books to a shelf. A null "to" takes them off "from".
  app.post<{ Body: { bookIds: string[]; to: string | null; from?: string | null; position?: number } }>(
    "/api/books/move",
    {
      schema: {
        body: {
          type: "object",
          required: ["bookIds", "to"],
          properties: {
            bookIds: { type: "array", items: { type: "string" }, minItems: 1 },
            to: { type: ["string", "null"] },
            from: { type: ["string", "null"] },
            position: { type: "integer", minimum: 0 },
          },
        },
      },
    },
    async (req) => {
      library.moveBooks(req.body.bookIds, req.body.to, req.body.from ?? null, req.body.position);
      return { ok: true };
    },
  );

  // Chat with the AI librarian. It only proposes changes; each is applied on its own once confirmed.
  app.post<{ Body: { messages: { role: "user" | "assistant"; content: string }[] } }>(
    "/api/chat",
    {
      schema: {
        body: {
          type: "object",
          required: ["messages"],
          properties: {
            messages: {
              type: "array",
              minItems: 1,
              maxItems: 40,
              items: {
                type: "object",
                required: ["role", "content"],
                properties: { role: { enum: ["user", "assistant"] }, content: { type: "string", maxLength: 8000 } },
              },
            },
          },
        },
      },
    },
    async (req) => library.chat(req.body.messages),
  );
  app.post<{ Body: { action: ChatAction } }>(
    "/api/chat/apply",
    { schema: { body: { type: "object", required: ["action"], properties: { action: { type: "object" } } } } },
    async (req) => {
      const a = req.body.action;
      return library.applyChatAction({
        type: a.type,
        bookIds: Array.isArray(a.bookIds) ? a.bookIds.map(String) : [],
        shelfId: a.shelfId ?? null,
        fromShelfId: a.fromShelfId ?? null,
        name: a.name ?? null,
        summary: String(a.summary ?? ""),
      });
    },
  );

  app.delete<{ Params: { id: string } }>("/api/shelves/:id", async (req, reply) => {
    library.deleteShelf(req.params.id);
    reply.status(204).send();
  });

  // Production: serve the built web app, with SPA fallback.
  if (fs.existsSync(config.webDist)) {
    await app.register(fastifyStatic, {
      root: config.webDist,
      // Headers below decide caching (the default would add max-age=0 to everything).
      cacheControl: false,
      setHeaders: (res, filePath) => {
        if (filePath.includes(`${"/"}assets${"/"}`)) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        // The page, the service worker and the manifest must always be checked for updates.
        else if (/(index\.html|sw\.js|manifest\.webmanifest|asset-manifest\.json)$/.test(filePath)) res.setHeader("Cache-Control", "no-cache");
        if (filePath.endsWith(".webmanifest")) res.setHeader("Content-Type", "application/manifest+json");
      },
    });
    app.setNotFoundHandler((req, reply) => {
      if (/^\/(api|assets|icons)\//.test(req.url)) return reply.status(404).send({ error: "Not found" });
      return reply.sendFile("index.html");
    });
  }

  return { app, library, storage, db };
}
