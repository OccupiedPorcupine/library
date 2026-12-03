import { completeCopy } from "./deviceRecords";
import { readDeviceFile } from "./deviceFiles";

/**
 * Device storage for pieces of book files (#69), designed to be shared with offline downloads (#13).
 *
 * A book file is cut into fixed blocks of BLOCK bytes (the same size pdf.js asks for). Blocks live in
 * two places: an in-memory LRU (fast, small) and the Cache API (survives reloads, capped in total).
 * Everything is keyed per book AND per ETag, so a rewritten file (the server packs PDFs in the
 * background) never mixes old and new bytes.
 *
 * Read-through: `getRange(start, end)` returns the bytes from memory, else the Cache API, else it
 * calls the `fetchRange` you gave `openBook()` for just the blocks that are missing (neighbouring
 * missing blocks go in one request) and stores them.
 *
 * Kept books (#13): a book the reader chose to keep is a complete file in OPFS (deviceFiles.ts), written by
 * the download manager (deviceBooks.ts) which reads missing blocks through `getRange(..., { store: false })`
 * (so blocks already read online are reused, and nothing is stored twice). `openBook()` answers from that
 * file when its ETag matches, `peek()` and `isComplete()` report it, and the 200 MB limit below never
 * counts or evicts it. It is only removed by `removeDownload()` (deviceBooks.ts). `markComplete()` is the
 * older way to pin a copy inside the Cache API; the downloader no longer uses it.
 *
 * The cache holds one small JSON "meta" entry per book (ETag, length, bytes stored, last use,
 * complete) next to the blocks, so the total size is known without scanning the blocks. When the
 * total goes over MAX_BYTES the least recently used incomplete books are removed.
 *
 * Not in the service worker's cache (sw.js leaves /api/ alone and this cache name does not start with
 * "library-", which the worker deletes on update). Without the Cache API (plain http, private mode)
 * only the memory LRU is used.
 */

/** Block size: also pdf.js's `rangeChunkSize`, so its requests line up with whole blocks. */
export const BLOCK = 256 * 1024;
/** Cap on the Cache API part, in bytes; the oldest incomplete books go first. */
export const MAX_BYTES = 200 * 1024 * 1024;
/** Mutable only so a test can use a small cap. */
export const limits = { maxBytes: MAX_BYTES };
/** Cap on the in-memory part. */
const MEMORY_BYTES = 48 * 1024 * 1024;

const CACHE_NAME = "pdf-chunks-v1";
const ROOT = "/__chunks/";

interface Meta {
  etag: string;
  length: number;
  /** Bytes of blocks stored in the Cache API. */
  bytes: number;
  used: number;
  complete: boolean;
}

export type FetchRange = (start: number, endExclusive: number) => Promise<Uint8Array>;

const memory = new Map<string, Uint8Array>();
let memoryBytes = 0;
const inflight = new Map<string, Promise<Uint8Array>>();
/** Meta of every known book, loaded once from the cache. */
let metas: Map<string, Meta> | null = null;
let metasLoading: Promise<Map<string, Meta>> | null = null;
const dirty = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

const cachePromise: Promise<Cache | null> =
  typeof caches === "undefined"
    ? Promise.resolve(null)
    : caches.open(CACHE_NAME).catch(() => null);

const enc = encodeURIComponent;
const metaUrl = (bookId: string) => `${location.origin}${ROOT}${enc(bookId)}/meta`;
const blockUrl = (bookId: string, etag: string, i: number) => `${location.origin}${ROOT}${enc(bookId)}/${enc(etag)}/${i}`;
const memKey = (bookId: string, etag: string, i: number) => `${bookId}\n${etag}\n${i}`;

function remember(key: string, data: Uint8Array): void {
  const old = memory.get(key);
  if (old) (memory.delete(key), (memoryBytes -= old.length));
  memory.set(key, data);
  memoryBytes += data.length;
  for (const [k, v] of memory) {
    if (memoryBytes <= MEMORY_BYTES) break;
    memory.delete(k);
    memoryBytes -= v.length;
  }
}

function recall(key: string): Uint8Array | undefined {
  const v = memory.get(key);
  if (v) (memory.delete(key), memory.set(key, v)); // most recently used
  return v;
}

async function loadMetas(): Promise<Map<string, Meta>> {
  if (metas) return metas;
  metasLoading ??= (async () => {
    const m = new Map<string, Meta>();
    const cache = await cachePromise;
    if (cache) {
      try {
        for (const req of await cache.keys()) {
          const path = new URL(req.url).pathname;
          if (!path.startsWith(ROOT) || !path.endsWith("/meta")) continue;
          const res = await cache.match(req);
          const id = decodeURIComponent(path.slice(ROOT.length, -"/meta".length));
          if (res) m.set(id, (await res.json()) as Meta);
        }
      } catch {
        // an unreadable cache is treated as empty
      }
    }
    return (metas = m);
  })();
  return metasLoading;
}

function flushLater(bookId: string): void {
  dirty.add(bookId);
  flushTimer ??= setTimeout(async () => {
    flushTimer = null;
    const cache = await cachePromise;
    const ids = [...dirty];
    dirty.clear();
    if (!cache || !metas) return;
    for (const id of ids) {
      const meta = metas.get(id);
      if (meta) await cache.put(metaUrl(id), new Response(JSON.stringify(meta), { headers: { "content-type": "application/json" } })).catch(() => {});
    }
  }, 1000);
}

/** Removes a book's blocks and meta from the cache and memory (any ETag). */
export async function removeBook(bookId: string): Promise<void> {
  const all = await loadMetas();
  all.delete(bookId);
  dirty.delete(bookId);
  for (const k of [...memory.keys()]) if (k.startsWith(`${bookId}\n`)) (memoryBytes -= memory.get(k)!.length, memory.delete(k));
  const cache = await cachePromise;
  if (!cache) return;
  const prefix = `${ROOT}${enc(bookId)}/`;
  try {
    for (const req of await cache.keys()) if (new URL(req.url).pathname.startsWith(prefix)) await cache.delete(req);
  } catch {
    // best effort
  }
}

/** What is stored for a book (its ETag and size), or null. No network. */
export async function peek(bookId: string): Promise<{ etag: string; length: number; complete: boolean } | null> {
  const kept = await completeCopy(bookId).catch(() => null);
  if (kept) return { etag: kept.etag, length: kept.length, complete: true };
  const m = (await loadMetas()).get(bookId);
  return m ? { etag: m.etag, length: m.length, complete: m.complete } : null;
}

/** Whether every block of the book's current file is on this device. */
export async function isComplete(bookId: string): Promise<boolean> {
  if (await completeCopy(bookId).catch(() => null)) return true;
  return (await loadMetas()).get(bookId)?.complete === true;
}

/** Keeps the cache under MAX_BYTES by dropping the least recently used incomplete books (never `keep`). */
async function evict(keep: string): Promise<void> {
  const all = await loadMetas();
  let total = 0;
  for (const m of all.values()) total += m.bytes;
  if (total <= limits.maxBytes) return;
  const order = [...all.entries()].filter(([id, m]) => id !== keep && !m.complete).sort((a, b) => a[1].used - b[1].used);
  for (const [id, m] of order) {
    if (total <= limits.maxBytes) break;
    total -= m.bytes;
    await removeBook(id);
  }
}

export interface BookChunks {
  readonly length: number;
  /**
   * The bytes [start, endExclusive) of the file. With `store: false`, blocks that are not on the device
   * are fetched but not kept (the downloader writes them to its own file instead).
   */
  getRange(start: number, endExclusive: number, opts?: { store?: boolean }): Promise<Uint8Array>;
  /** Stores bytes you already have: `start` is a multiple of BLOCK and the data is whole blocks (the last may be short). */
  put(start: number, data: Uint8Array): void;
  /** Whether the whole file is stored. */
  isComplete(): boolean;
  /** Pins the book: call after every block has been stored (offline downloads). */
  markComplete(): void;
}

/**
 * Opens a book's chunk store for one ETag. `fetchRange` fetches bytes from the server (and should
 * throw if the server's ETag is not `etag`). Any older version of the same book is dropped.
 */
export async function openBook(bookId: string, etag: string, length: number, fetchRange: FetchRange): Promise<BookChunks> {
  const copy = await completeCopy(bookId).catch(() => null);
  if (copy && copy.etag === etag && copy.length === length) {
    const file = await readDeviceFile(copy.file);
    if (file && file.size === length) return deviceChunks(file);
  }
  const all = await loadMetas();
  const cache = await cachePromise;
  let meta = all.get(bookId);
  if (meta && (meta.etag !== etag || meta.length !== length)) {
    await removeBook(bookId);
    meta = undefined;
  }
  if (!meta) all.set(bookId, (meta = { etag, length, bytes: 0, used: Date.now(), complete: false }));
  meta.used = Date.now();
  flushLater(bookId);
  const m = meta;
  const blocks = Math.ceil(length / BLOCK);

  const blockBytes = (i: number) => Math.min(BLOCK, length - i * BLOCK);

  async function fromCache(i: number): Promise<Uint8Array | undefined> {
    if (!cache) return undefined;
    try {
      const res = await cache.match(blockUrl(bookId, etag, i));
      if (!res) return undefined;
      const data = new Uint8Array(await res.arrayBuffer());
      return data.length === blockBytes(i) ? data : undefined;
    } catch {
      return undefined;
    }
  }

  /** Splits bytes that start on a block boundary into blocks and stores each. */
  function store(first: number, data: Uint8Array): Uint8Array[] {
    const out: Uint8Array[] = [];
    for (let i = first; i * BLOCK < first * BLOCK + data.length; i++) {
      const block = data.subarray((i - first) * BLOCK, Math.min(data.length, (i - first + 1) * BLOCK));
      if (block.length !== blockBytes(i)) throw new Error("Not a whole block");
      out.push(block);
      remember(memKey(bookId, etag, i), block);
      if (cache && all.get(bookId) === m) {
        m.bytes += block.length;
        void cache.put(blockUrl(bookId, etag, i), new Response(block.slice())).catch(() => {});
      }
    }
    flushLater(bookId);
    void evict(bookId);
    return out;
  }

  /** Fetches blocks [first, last] in one request and stores each. */
  function download(first: number, last: number): Promise<Uint8Array[]> {
    const start = first * BLOCK;
    const end = Math.min(length, (last + 1) * BLOCK);
    return fetchRange(start, end).then((data) => {
      if (data.length !== end - start) throw new Error("Short read from the server");
      return store(first, data);
    });
  }

  /** Reads [start, end) from memory or the cache and fetches only what is missing, storing nothing. */
  async function readThrough(start: number, end: number): Promise<Uint8Array> {
    const first = Math.floor(start / BLOCK);
    const last = Math.floor((end - 1) / BLOCK);
    const out = new Uint8Array(end - start);
    const missing: number[] = [];
    for (let i = first; i <= last; i++) {
      const hit = recall(memKey(bookId, etag, i)) ?? (await fromCache(i));
      if (!hit) {
        missing.push(i);
        continue;
      }
      const from = Math.max(start, i * BLOCK);
      const to = Math.min(end, i * BLOCK + hit.length);
      out.set(hit.subarray(from - i * BLOCK, to - i * BLOCK), from - start);
    }
    // Neighbouring missing blocks go in one request.
    for (let k = 0; k < missing.length; ) {
      let j = k;
      while (j + 1 < missing.length && missing[j + 1] === missing[j]! + 1) j++;
      const a = Math.max(start, missing[k]! * BLOCK);
      const b = Math.min(end, (missing[j]! + 1) * BLOCK);
      const data = await fetchRange(a, b);
      if (data.length !== b - a) throw new Error("Short read from the server");
      out.set(data, a - start);
      k = j + 1;
    }
    return out;
  }

  return {
    length,
    isComplete: () => m.complete,
    put(start, data) {
      if (start % BLOCK !== 0) throw new Error("Blocks start on multiples of BLOCK");
      store(start / BLOCK, data);
    },
    markComplete() {
      m.complete = true;
      flushLater(bookId);
    },
    async getRange(start, endExclusive, opts) {
      const end = Math.min(endExclusive, length);
      if (start >= end) return new Uint8Array(0);
      m.used = Date.now();
      if (opts?.store === false) return readThrough(start, end);
      const first = Math.floor(start / BLOCK);
      const last = Math.floor((end - 1) / BLOCK);
      const got = new Map<number, Uint8Array>();
      const missing: number[] = [];
      await Promise.all(
        Array.from({ length: last - first + 1 }, (_, k) => first + k).map(async (i) => {
          const key = memKey(bookId, etag, i);
          const hit = recall(key) ?? (await fromCache(i));
          if (hit) (got.set(i, hit), remember(key, hit));
          else missing.push(i);
        }),
      );
      // Neighbouring missing blocks share one request; blocks already being fetched are waited for.
      missing.sort((a, b) => a - b);
      // A concurrent read may have stored some of them while we looked.
      for (let k = missing.length - 1; k >= 0; k--) {
        const again = recall(memKey(bookId, etag, missing[k]!));
        if (again) (got.set(missing[k]!, again), missing.splice(k, 1));
      }
      const waits: Promise<void>[] = [];
      for (let k = 0; k < missing.length; ) {
        const a = missing[k]!;
        const existing = inflight.get(memKey(bookId, etag, a));
        let j = k;
        if (!existing) {
          while (j + 1 < missing.length && missing[j + 1] === missing[j]! + 1 && !inflight.has(memKey(bookId, etag, missing[j + 1]!))) j++;
        }
        const b = missing[j]!;
        const p = existing ? existing.then((d) => [d]) : download(a, b);
        if (!existing) {
          for (let i = a; i <= b; i++) {
            const idx = i - a;
            inflight.set(memKey(bookId, etag, i), p.then((blocks) => blocks[idx]!));
          }
          void p.then(
            () => undefined,
            () => undefined,
          ).finally(() => {
            for (let i = a; i <= b; i++) inflight.delete(memKey(bookId, etag, i));
          });
        }
        waits.push(p.then((blocks) => blocks.forEach((d, idx) => got.set(a + idx, d))));
        k = j + 1;
      }
      await Promise.all(waits);
      const out = new Uint8Array(end - start);
      for (let i = first; i <= last; i++) {
        const block = got.get(i)!;
        const from = Math.max(start, i * BLOCK);
        const to = Math.min(end, i * BLOCK + block.length);
        out.set(block.subarray(from - i * BLOCK, to - i * BLOCK), from - start);
      }
      return out;
    },
  };
}

/** A complete file on the device, read in slices (nothing is loaded whole). */
function deviceChunks(file: File): BookChunks {
  return {
    length: file.size,
    isComplete: () => true,
    put() {},
    markComplete() {},
    async getRange(start, endExclusive) {
      const end = Math.min(endExclusive, file.size);
      return start >= end ? new Uint8Array(0) : new Uint8Array(await file.slice(start, end).arrayBuffer());
    },
  };
}
