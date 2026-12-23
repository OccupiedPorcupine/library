import fs from "node:fs/promises";
import path from "node:path";
import type { Db } from "./db.js";
import { collectNotes, toMarkdown, uniqueFileNames } from "./notesExport.js";

/**
 * Automatic export to a folder (#17): with EXPORT_DIR set, one Markdown file per book with notes, refreshed a
 * few seconds after notes change and once at startup.
 *
 * - A manifest (`.library-notes.json`) records which file belongs to which book, so a book whose title changes
 *   has its file renamed, and a book whose notes are all deleted (or that is deleted) has its file removed.
 *   Only files named in the manifest are ever renamed or removed.
 * - Another `.md` file already in the folder (someone's own note with the same name) is never overwritten: the
 *   book's file gets its id added to the name instead. A file with a `library_id:` line is taken as ours
 *   (a manifest that was lost).
 * - A file is only written when something in it other than the export date changed, and is written to a
 *   temporary file first, so an editor or sync tool never sees half a file.
 * - Errors (a share that is offline, a read-only folder) are logged and tried again at the next refresh.
 */

export const MANIFEST = ".library-notes.json";
const DEFAULT_DELAY_MS = 5000;

type Log = (msg: string, err?: unknown) => void;

/** The file without its `exported:` line, to tell whether anything else changed. */
const withoutDate = (s: string) => s.replace(/^exported: .*\n/m, "");

/** A name from the manifest that is safe to touch: a plain `.md` file inside the folder. */
const plainName = (n: unknown): n is string => typeof n === "string" && n.endsWith(".md") && n === path.basename(n) && !n.startsWith(".");

export interface RunResult {
  written: string[];
  renamed: [string, string][];
  removed: string[];
  errors: number;
}

export class NotesAutoExport {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<RunResult | null> | null = null;
  private again = false;
  private closed = false;

  constructor(
    private db: Db,
    readonly dir: string,
    private opts: { publicUrl?: string; delayMs?: number; log?: Log; now?: () => Date } = {},
  ) {}

  /** Something changed: refresh after a quiet moment (each poke pushes it back). */
  poke() {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run();
    }, this.opts.delayMs ?? DEFAULT_DELAY_MS);
    this.timer.unref?.();
  }

  get pending() {
    return this.timer !== null;
  }

  /** Runs a pending refresh now (tests, shutdown). */
  async flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      await this.run();
    } else await this.running;
  }

  /** Refreshes the folder now; a call while one is running makes it go once more afterwards. Never throws. */
  run(): Promise<RunResult | null> {
    if (this.closed) return Promise.resolve(null);
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      let result: RunResult | null = null;
      do {
        this.again = false;
        try {
          result = await this.refresh();
        } catch (e) {
          this.opts.log?.(`Notes export to ${this.dir} failed`, e);
          result = null;
        }
      } while (this.again && !this.closed);
      this.running = null;
      return result;
    })();
    return this.running;
  }

  async close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running;
  }

  private async readManifest(): Promise<Record<string, string>> {
    try {
      const raw = JSON.parse(await fs.readFile(path.join(this.dir, MANIFEST), "utf8")) as { files?: Record<string, unknown> };
      const out: Record<string, string> = {};
      for (const [id, name] of Object.entries(raw.files ?? {})) if (plainName(name)) out[id] = name;
      return out;
    } catch {
      return {};
    }
  }

  private async writeAtomic(name: string, content: string) {
    const tmp = path.join(this.dir, `.${name}.${process.pid}.tmp`);
    try {
      await fs.writeFile(tmp, content, "utf8");
      await fs.rename(tmp, path.join(this.dir, name));
    } catch (e) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }

  /** Other `.md` files in the folder that aren't ours (lower case), so a book's file never replaces one. */
  private async foreignNames(owned: Set<string>): Promise<Set<string>> {
    const out = new Set<string>();
    for (const name of await fs.readdir(this.dir)) {
      if (!name.toLowerCase().endsWith(".md") || owned.has(name)) continue;
      let head = "";
      try {
        const fh = await fs.open(path.join(this.dir, name), "r");
        try {
          const { bytesRead, buffer } = await fh.read(Buffer.alloc(2048), 0, 2048, 0);
          head = buffer.subarray(0, bytesRead).toString("utf8");
        } finally {
          await fh.close();
        }
      } catch {
        // Unreadable: leave it alone.
      }
      if (!/^library_id: /m.test(head)) out.add(name.toLowerCase());
    }
    return out;
  }

  private async refresh(): Promise<RunResult> {
    const log = this.opts.log;
    const result: RunResult = { written: [], renamed: [], removed: [], errors: 0 };
    await fs.mkdir(this.dir, { recursive: true });
    const before = await this.readManifest();
    const after: Record<string, string> = {};
    const books = collectNotes(this.db, { base: this.opts.publicUrl ?? null });
    const names = uniqueFileNames(
      books.map((b) => ({ id: b.book.id, title: b.book.title, addedAt: b.book.addedAt })),
      await this.foreignNames(new Set(Object.values(before))),
    );
    const exportedAt = (this.opts.now?.() ?? new Date()).toISOString();

    // Renames first, all of them, so two books that swap names end up right once their files are written.
    for (const b of books) {
      const from = before[b.book.id];
      const to = names.get(b.book.id)!;
      if (!from || from === to) continue;
      try {
        await fs.rename(path.join(this.dir, from), path.join(this.dir, to));
        result.renamed.push([from, to]);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
          result.errors++;
          log?.(`Couldn't rename ${from} to ${to} in ${this.dir}`, e);
        }
      }
    }

    for (const b of books) {
      const name = names.get(b.book.id)!;
      const content = toMarkdown(b, exportedAt);
      try {
        const current = await fs.readFile(path.join(this.dir, name), "utf8").catch(() => null);
        if (current === null || withoutDate(current) !== withoutDate(content)) {
          await this.writeAtomic(name, content);
          result.written.push(name);
        }
        after[b.book.id] = name;
      } catch (e) {
        result.errors++;
        log?.(`Couldn't write ${name} in ${this.dir}`, e);
        // Keep the old entry so the file is still ours to fix next time.
        if (before[b.book.id]) after[b.book.id] = before[b.book.id]!;
      }
    }

    // Books that no longer have notes (or no longer exist).
    const kept = new Set(Object.values(after).map((n) => n.toLowerCase()));
    for (const [id, name] of Object.entries(before)) {
      if (id in after || kept.has(name.toLowerCase())) continue;
      try {
        await fs.rm(path.join(this.dir, name));
        result.removed.push(name);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
          result.errors++;
          log?.(`Couldn't remove ${name} from ${this.dir}`, e);
          after[id] = name;
        }
      }
    }

    try {
      await this.writeAtomic(MANIFEST, `${JSON.stringify({ note: "Written by Library: which file holds which book's notes.", files: after }, null, 2)}\n`);
    } catch (e) {
      result.errors++;
      log?.(`Couldn't write ${MANIFEST} in ${this.dir}`, e);
    }
    return result;
  }
}
