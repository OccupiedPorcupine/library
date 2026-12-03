/**
 * Book files kept on this device (#13), in OPFS (the origin-private file system): built for big
 * files, and the reader can slice parts out of one without loading the whole thing into memory.
 *
 * Reading uses `getFile()` (a lazy `File`; works everywhere OPFS does). Writing goes through a worker
 * (deviceWriter.worker.ts) because Safari only allows writes there. A file is named after the book
 * and a hash of its ETag, so a new version of the book is written next to the old one and swapped in
 * when complete.
 */

export function deviceSupported(): boolean {
  return typeof navigator !== "undefined" && !!navigator.storage?.getDirectory && typeof Worker !== "undefined" && typeof indexedDB !== "undefined";
}

/** A short, filename-safe hash of an ETag. */
export function etagKey(etag: string): string {
  let h = 2166136261;
  for (let i = 0; i < etag.length; i++) h = Math.imul(h ^ etag.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

export const deviceFileName = (bookId: string, etag: string) => `${bookId.replace(/[^\w-]/g, "_")}-${etagKey(etag)}.bin`;

async function dir(create = false): Promise<FileSystemDirectoryHandle | null> {
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle("library-books", { create });
  } catch {
    return null;
  }
}

/** The stored file, or null if there is none. */
export async function readDeviceFile(name: string): Promise<File | null> {
  try {
    const d = await dir();
    return d ? await (await d.getFileHandle(name)).getFile() : null;
  } catch {
    return null;
  }
}

export async function removeDeviceFile(name: string): Promise<void> {
  try {
    await (await dir())?.removeEntry(name);
  } catch {
    // already gone
  }
}

/** Names of all files in the folder (to clean up strays). */
export async function listDeviceFiles(): Promise<string[]> {
  const d = await dir();
  if (!d) return [];
  const out: string[] = [];
  // @ts-expect-error entries() is missing from the DOM typings in this TypeScript version
  for await (const [name] of d.entries()) out.push(name as string);
  return out;
}

/** Writes one file through the worker: `open()`, `write()` any number of times, `close()`. */
export class DeviceWriter {
  private worker = new Worker(new URL("./deviceWriter.worker.ts", import.meta.url), { type: "module" });
  private next = 1;
  private waiting = new Map<number, { ok: (v: { size?: number }) => void; fail: (e: Error) => void }>();

  constructor() {
    this.worker.onmessage = (e: MessageEvent<{ id: number; ok: boolean; size?: number; error?: string; name?: string }>) => {
      const w = this.waiting.get(e.data.id);
      this.waiting.delete(e.data.id);
      if (!w) return;
      if (e.data.ok) w.ok(e.data);
      else w.fail(Object.assign(new Error(e.data.error ?? "Write failed"), { name: e.data.name ?? "Error" }));
    };
    this.worker.onerror = (e) => {
      for (const w of this.waiting.values()) w.fail(new Error(e.message || "The file writer stopped"));
      this.waiting.clear();
    };
  }

  private send(msg: Record<string, unknown>, transfer: Transferable[] = []): Promise<{ size?: number }> {
    const id = this.next++;
    return new Promise((ok, fail) => {
      this.waiting.set(id, { ok, fail });
      this.worker.postMessage({ id, ...msg }, transfer);
    });
  }

  /** Opens (creating) the file, cutting it back to `keep` bytes if longer. Returns how many bytes it holds. */
  async open(name: string, keep: number): Promise<number> {
    return (await this.send({ op: "open", name, size: keep })).size ?? 0;
  }

  write(at: number, data: Uint8Array): Promise<unknown> {
    // The buffer is handed over, so give it a copy when it is a view into something bigger.
    const own = data.byteOffset === 0 && data.byteLength === data.buffer.byteLength ? data : data.slice();
    return this.send({ op: "write", at, data: own }, [own.buffer]);
  }

  async close(): Promise<void> {
    try {
      await this.send({ op: "close" });
    } finally {
      this.worker.terminate();
    }
  }
}
