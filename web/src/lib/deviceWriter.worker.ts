/**
 * Writes book files into OPFS (#13). Safari only lets a worker write to OPFS (`createSyncAccessHandle`;
 * `createWritable` is missing before Safari 26), so every write goes through here. Messages are
 * answered in order, one reply per request.
 */
type Req =
  | { id: number; op: "open"; name: string; size: number }
  | { id: number; op: "write"; at: number; data: Uint8Array }
  | { id: number; op: "close" };

/** Worker-only API, missing from the DOM typings. */
interface SyncHandle {
  getSize(): number;
  truncate(size: number): void;
  write(data: Uint8Array, opts: { at: number }): number;
  flush(): void;
  close(): void;
}

let handle: SyncHandle | null = null;

async function dir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle("library-books", { create: true });
}

self.onmessage = async (e: MessageEvent<Req>) => {
  const m = e.data;
  try {
    if (m.op === "open") {
      handle?.close();
      const file = await (await dir()).getFileHandle(m.name, { create: true });
      handle = await (file as unknown as { createSyncAccessHandle(): Promise<SyncHandle> }).createSyncAccessHandle();
      // Resuming keeps what is there up to `size`; a longer file means a torn write, so cut it back.
      if (handle.getSize() > m.size) handle.truncate(m.size);
      (self as unknown as Worker).postMessage({ id: m.id, ok: true, size: handle.getSize() });
    } else if (m.op === "write") {
      if (!handle) throw new Error("No file open");
      const n = handle.write(m.data, { at: m.at });
      if (n !== m.data.length) throw new Error("Short write (is the disk full?)");
      handle.flush();
      (self as unknown as Worker).postMessage({ id: m.id, ok: true });
    } else {
      handle?.close();
      handle = null;
      (self as unknown as Worker).postMessage({ id: m.id, ok: true });
    }
  } catch (err) {
    (self as unknown as Worker).postMessage({ id: m.id, ok: false, error: (err as Error).message, name: (err as Error).name });
  }
};
