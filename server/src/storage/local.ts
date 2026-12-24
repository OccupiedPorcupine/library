import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { ByteRange, Storage, StoredObject } from "./types.js";

/** Stores files in a folder: a local disk or a mounted NAS share (NFS/SMB). */
export class LocalStorage implements Storage {
  readonly name = "local";
  constructor(private root: string) {}

  private resolve(key: string): string {
    const full = path.resolve(this.root, key);
    if (full !== this.root && !full.startsWith(this.root + path.sep)) {
      throw new Error(`Key escapes storage root: ${key}`);
    }
    return full;
  }

  async check(): Promise<void> {
    await fsp.mkdir(this.root, { recursive: true });
    const probe = path.join(this.root, `.write-test-${process.pid}`);
    await fsp.writeFile(probe, "ok");
    await fsp.rm(probe);
  }

  async put(key: string, body: Buffer): Promise<void> {
    const full = this.resolve(key);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    const tmp = `${full}.part`;
    await fsp.writeFile(tmp, body);
    await fsp.rename(tmp, full);
  }

  /** Atomic like put: copy next to the target, then rename over it. */
  async putFile(key: string, filePath: string): Promise<void> {
    const full = this.resolve(key);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    const tmp = `${full}.part`;
    try {
      await fsp.copyFile(filePath, tmp);
      await fsp.rename(tmp, full);
    } finally {
      await fsp.rm(tmp, { force: true });
    }
  }

  async get(key: string, range?: ByteRange): Promise<StoredObject> {
    const full = this.resolve(key);
    const { size } = await fsp.stat(full);
    const stream = fs.createReadStream(full, range ? { start: range.start, end: range.end } : undefined);
    return { stream, size };
  }

  async head(key: string) {
    try {
      const { size, mtimeMs } = await fsp.stat(this.resolve(key));
      return { size, mtimeMs };
    } catch {
      return null;
    }
  }

  async delete(key: string): Promise<void> {
    await fsp.rm(this.resolve(key), { force: true });
  }

  async removeEmptyFolder(prefix: string): Promise<void> {
    const full = this.resolve(prefix);
    if (full === this.root) return;
    // rmdir only removes an empty folder: anything still inside keeps it, and so does a folder that's gone.
    await fsp.rmdir(full).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT" && e.code !== "ENOTEMPTY" && e.code !== "EEXIST") throw e;
    });
  }

  async *list(prefix = ""): AsyncIterable<{ key: string; size: number; mtimeMs: number }> {
    const start = this.resolve(prefix || ".");
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(start, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const key = path.posix.join(prefix, e.name);
      if (e.isDirectory()) yield* this.list(key);
      else if (e.isFile()) {
        const { size, mtimeMs } = await fsp.stat(this.resolve(key));
        yield { key, size, mtimeMs };
      }
    }
  }

  /**
   * One watcher per folder, since recursive watching gives up on the first folder it can't read
   * (lost+found on a mounted disk). Covers and hidden or half-written files are ours: ignored.
   */
  watch(onChange: () => void): () => void {
    const watchers = new Map<string, fs.FSWatcher>();
    let stopped = false;
    const drop = (dir: string) => {
      watchers.get(dir)?.close();
      watchers.delete(dir);
    };
    const add = async (dir: string): Promise<void> => {
      if (stopped || watchers.has(dir) || dir === path.join(this.root, "covers")) return;
      try {
        const w = fs.watch(dir, { persistent: false }, (_event, name) => {
          if (name && (name.startsWith(".") || name.endsWith(".part"))) return;
          onChange();
          if (name) void addIfDir(path.join(dir, name));
        });
        w.on("error", () => drop(dir));
        watchers.set(dir, w);
        for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
          if (e.isDirectory() && !e.name.startsWith(".")) await add(path.join(dir, e.name));
        }
      } catch {
        // Not readable, or gone again: the periodic scan covers what it can.
        drop(dir);
      }
    };
    const addIfDir = async (full: string) => {
      const stat = await fsp.stat(full).catch(() => null);
      if (!stat) drop(full);
      else if (stat.isDirectory() && !watchers.has(full)) {
        await add(full);
        // Files may have landed in the new folder before it was being watched.
        if (!stopped) onChange();
      }
    };
    void add(this.root);
    return () => {
      stopped = true;
      for (const dir of [...watchers.keys()]) drop(dir);
    };
  }
}
