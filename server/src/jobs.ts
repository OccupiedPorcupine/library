import fs from "node:fs";
import fsp from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { ownsFile, type BookRow, type Db } from "./db.js";
import { CONTENT_TYPES } from "./formats/index.js";
import type { Storage } from "./storage/index.js";

/**
 * The per-book background job (#69, shared by #70, #72 and #76).
 *
 * One low-priority job per book runs an ordered list of steps. Each step records "done at version X"
 * in the `book_jobs` table, so work survives restarts and is never repeated. Books are handled one at
 * a time. A new upload is enqueued right away; at startup `resume()` queues every existing book that
 * still has a step to run.
 *
 * ADDING A STEP (for #70 page text, #76 page labels, #72 previews):
 *   1. Write a `JobStep` (see `linearizeStep` in ./linearize.ts for a full example):
 *        export const pageTextStep: JobStep = {
 *          name: "page-text",          // unique, stable: it is the key in book_jobs
 *          version: 1,                 // raise it to run the step again on every book (e.g. better detection)
 *          appliesTo: (b) => b.format === "pdf",   // optional; default is every book
 *          async run(ctx) {
 *            const data = await ctx.read();        // the book's current file (after earlier steps)
 *            ...                                   // write results to your own tables or the derived-files cache
 *            return { status: "done" };            // or { status: "skipped", note: "why" }
 *          },
 *        };
 *      A step that can't run right now (a missing tool) returns { status: "unavailable" }: nothing is
 *      recorded and it is tried again at the next start. A step that throws is logged, not recorded and
 *      not retried until the next start; the following steps still run.
 *   2. Add it to the END of BOOK_STEPS in ./jobSteps.ts. Order matters: steps run top to bottom.
 *      Only a step that rewrites the book file may call `ctx.replaceFile()` (it bumps the file version,
 *      so the ETag changes); keep that at step 1 so later steps see the final file.
 *   3. Tables a step needs go in a new migration at the END of the list in db.ts.
 * Steps must be safe to run twice and must cope with the book having been deleted meanwhile.
 */

export type StepResult =
  | { status: "done" | "skipped"; note?: string }
  /** Can't run now (e.g. a tool isn't installed). Not recorded; tried again at the next start. */
  | { status: "unavailable" };

export interface JobContext {
  book: BookRow;
  db: Db;
  storage: Storage;
  log: (msg: string, err?: unknown) => void;
  /** The book's current file. */
  read: () => Promise<Buffer>;
  /**
   * Replaces the stored file with new bytes of the same book. Keeps the original content hash (so
   * duplicate detection still works), updates the size and bumps `file_version` (the ETag changes).
   */
  replaceFile: (data: Buffer) => Promise<void>;
  /** True once the runner is shutting down: long steps should stop early (return "unavailable" to be resumed at the next start). */
  stopping: () => boolean;
  /** Streams the book's current file to a local path without holding it in memory. */
  readToFile: (filePath: string) => Promise<void>;
  /** Like replaceFile, from a local file; streams when the storage driver supports it. */
  replaceFromFile: (filePath: string) => Promise<void>;
}

export interface JobStep {
  /** Unique and stable: the key under which "done" is recorded. */
  name: string;
  /** Raise to make the step run again on books that already ran an older version. */
  version: number;
  appliesTo?: (book: BookRow) => boolean;
  run: (ctx: JobContext) => Promise<StepResult>;
}

export interface BookJobsOptions {
  log?: (msg: string, err?: unknown) => void;
  /** Pause between books so the job stays out of the way of reading. Default 250 ms. */
  gapMs?: number;
}

async function readAll(stream: AsyncIterable<Buffer | string>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  return Buffer.concat(chunks);
}

/** Without putFile, a file is buffered only up to this size. */
const BUFFER_FALLBACK_BYTES = 64 * 1024 * 1024;

export class BookJobs {
  private queue: string[] = [];
  private queued = new Set<string>();
  /** Steps that failed in this process: not retried until the next start. */
  private failed = new Set<string>();
  private draining: Promise<void> | null = null;
  private closed = false;

  constructor(
    private db: Db,
    private storage: Storage,
    private steps: JobStep[],
    private opts: BookJobsOptions = {},
  ) {}

  /** Queues a book (a new upload) and starts the job if it isn't running. `first`: ahead of the others (someone is waiting, #15). */
  enqueue(id: string, first = false): void {
    if (this.closed) return;
    if (this.queued.has(id)) {
      if (first) this.queue = [id, ...this.queue.filter((q) => q !== id)];
      return;
    }
    this.queued.add(id);
    if (first) this.queue.unshift(id);
    else this.queue.push(id);
    this.draining ??= this.drain().finally(() => (this.draining = null));
  }

  /** At startup: queue every book that still has a step to run (oldest first). */
  resume(): number {
    const rows = this.db.prepare("SELECT * FROM books ORDER BY added_at").all() as BookRow[];
    let n = 0;
    for (const b of rows) {
      if (this.pending(b).length) (this.enqueue(b.id), n++);
    }
    return n;
  }

  /** Resolves when the queue is empty (used by tests). */
  async idle(): Promise<void> {
    while (this.draining) await this.draining;
  }

  /** Stops taking work and waits for the step in progress to finish. */
  async close(): Promise<void> {
    this.closed = true;
    this.queue = [];
    await this.idle();
  }

  private done(bookId: string): Map<string, number> {
    const rows = this.db.prepare("SELECT step, version FROM book_jobs WHERE book_id = ?").all(bookId) as { step: string; version: number }[];
    return new Map(rows.map((r) => [r.step, r.version]));
  }

  private pending(book: BookRow): JobStep[] {
    const done = this.done(book.id);
    return this.steps.filter((s) => (s.appliesTo?.(book) ?? true) && (done.get(s.name) ?? 0) < s.version);
  }

  private async drain(): Promise<void> {
    while (this.queue.length && !this.closed) {
      const id = this.queue.shift()!;
      this.queued.delete(id);
      try {
        await this.runBook(id);
      } catch (e) {
        this.opts.log?.(`book job for ${id}`, e);
      }
      await new Promise((r) => setTimeout(r, this.opts.gapMs ?? 250));
    }
  }

  private async runBook(id: string): Promise<void> {
    for (const step of this.steps) {
      if (this.closed) return;
      // Re-read the book for every step: an earlier step may have changed the file.
      const book = this.db.prepare("SELECT * FROM books WHERE id = ?").get(id) as BookRow | undefined;
      if (!book) return;
      if (!this.pending(book).includes(step) || this.failed.has(`${id}:${step.name}`)) continue;
      try {
        const res = await step.run(this.context(book));
        // Deleted while the step ran: nothing to record (its rows went with the book).
        if (!this.exists(id)) return;
        if (res.status !== "unavailable") {
          this.db
            .prepare(
              `INSERT INTO book_jobs (book_id, step, version, result) VALUES (?, ?, ?, ?)
               ON CONFLICT(book_id, step) DO UPDATE SET version = excluded.version, result = excluded.result,
                 at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
            )
            .run(id, step.name, step.version, res.note ? `${res.status}: ${res.note}` : res.status);
        }
      } catch (e) {
        if (!this.exists(id)) return;
        this.failed.add(`${id}:${step.name}`);
        this.opts.log?.(`step ${step.name} for ${id}`, e);
      }
    }
  }

  private exists = (id: string) => !!this.db.prepare("SELECT 1 FROM books WHERE id = ?").get(id);

  private async swap(book: BookRow, size: number, write: () => Promise<void>): Promise<void> {
    if (!this.exists(book.id)) throw new Error("book was deleted");
    await write();
    if (!this.exists(book.id)) {
      // Deleted while the new file was being written: the write put an uploaded book's file back, so take it
      // away again (a file in the owner's books folder is theirs, and stays).
      if (ownsFile(book)) {
        await this.storage.delete(book.file_key).catch((e) => this.opts.log?.(`removing ${book.file_key}`, e));
        await this.storage.removeEmptyFolder?.(`books/${book.id}`).catch((e) => this.opts.log?.(`removing books/${book.id}`, e));
      }
      throw new Error("book was deleted");
    }
    this.db.prepare("UPDATE books SET file_size = ?, file_version = file_version + 1 WHERE id = ?").run(size, book.id);
  }

  private context(book: BookRow): JobContext {
    return {
      book,
      db: this.db,
      storage: this.storage,
      log: (msg, err) => this.opts.log?.(msg, err),
      stopping: () => this.closed,
      read: async () => readAll((await this.storage.get(book.file_key)).stream),
      replaceFile: (data) => this.swap(book, data.length, () => this.storage.put(book.file_key, data, CONTENT_TYPES[book.format])),
      readToFile: async (filePath) => {
        await pipeline((await this.storage.get(book.file_key)).stream, fs.createWriteStream(filePath));
      },
      replaceFromFile: async (filePath) => {
        const { size } = await fsp.stat(filePath);
        await this.swap(book, size, async () => {
          if (this.storage.putFile) return this.storage.putFile(book.file_key, filePath, CONTENT_TYPES[book.format]);
          if (size > BUFFER_FALLBACK_BYTES) throw new Error("storage cannot stream uploads and the file is too large to buffer");
          await this.storage.put(book.file_key, await fsp.readFile(filePath), CONTENT_TYPES[book.format]);
        });
      },
    };
  }
}
