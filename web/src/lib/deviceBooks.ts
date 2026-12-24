/**
 * "Keep downloaded" (#13): the download manager.
 *
 * `keepBook()` asks for persistent storage, checks there is room, then downloads the file in the
 * background into OPFS with progress, and records the book (details, cover, ETag) in IndexedDB. A
 * download resumes where it stopped (after a failure, a reload, or coming back online). When the server's
 * ETag changes the copy is stale: `refreshIfStale()` downloads the new version next to the old one,
 * which stays readable until the new one is complete. `removeDownload()` deletes the file and records.
 *
 * Blocks already read online (the chunk store) are reused, not fetched again.
 */
import { api, type Book, type BookDetail, type LibraryOverview, type Shelf } from "./api";
import { uncacheBook } from "./annotationCache";
import { dropBookOps } from "./outbox";
import { BLOCK, openBook, removeBook as dropRangeCache } from "./chunkStore";
import { dbGet, dbPut } from "./deviceDb";
import { deleteKept, getKept, listKept, putKept, type DeviceCopy, type KeptBook } from "./deviceRecords";
import { DeviceWriter, deviceFileName, deviceSupported, listDeviceFiles, readDeviceFile, removeDeviceFile } from "./deviceFiles";
import { fetchPart, StaleFileError } from "./fileFetch";

/** Bytes fetched and written per step (8 blocks, one request). */
const STEP = 8 * BLOCK;
/** Room to leave free on top of the book itself. */
const HEADROOM = 32 * 1024 * 1024;
const RETRIES = 5;

export interface Download {
  /** `queued`: waiting for a connection or a turn; `running`: bytes are moving. */
  phase: "running" | "waiting" | "failed";
  progress: number;
  error?: string;
}

/** The pure part of the space check: whether `size` bytes fit in what the browser says is free. */
export function hasRoom(size: number, est: { usage?: number; quota?: number } | undefined): boolean {
  if (!est || est.quota == null || est.usage == null) return true;
  return est.quota - est.usage >= size + HEADROOM;
}

/** Whether a kept copy is older than the server's file. */
export const isStale = (have: DeviceCopy | undefined, serverEtag: string | undefined) => !!have && !!serverEtag && have.etag !== serverEtag;

// --- Status, for the UI (useSyncExternalStore) ---------------------------------------------------------

export interface DeviceState {
  /** Book ids with a complete copy on this device. */
  kept: ReadonlySet<string>;
  /** Books being downloaded (or waiting to), by id. */
  downloads: ReadonlyMap<string, Download>;
  /** Whether the browser agreed to keep our storage (null: not asked yet). */
  persisted: boolean | null;
}

let state: DeviceState = { kept: new Set(), downloads: new Map(), persisted: null };
const listeners = new Set<() => void>();
const emit = (next: Partial<DeviceState>) => {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
};
export const deviceStore = {
  subscribe(l: () => void) {
    listeners.add(l);
    return () => void listeners.delete(l);
  },
  getSnapshot: () => state,
};

function setDownload(id: string, d: Download | null) {
  const downloads = new Map(state.downloads);
  if (d) downloads.set(id, d);
  else downloads.delete(id);
  emit({ downloads });
}
function setKept(id: string, on: boolean) {
  const kept = new Set(state.kept);
  if (on) kept.add(id);
  else kept.delete(id);
  emit({ kept });
}

/** Loads what is already on the device; call once at start. */
export async function loadDevice(): Promise<void> {
  if (!deviceSupported()) return;
  const books = await listKept();
  emit({ kept: new Set(books.filter((b) => b.have).map((b) => b.id)) });
  try {
    emit({ persisted: (await navigator.storage.persisted?.()) ?? null });
  } catch {
    // unknown
  }
}

// --- Downloading ----------------------------------------------------------------------------------

const running = new Map<string, Promise<void>>();
const aborts = new Map<string, AbortController>();

async function coverBlob(detail: BookDetail): Promise<Blob | undefined> {
  if (!detail.coverUrl) return undefined;
  try {
    const res = await fetch(detail.coverUrl);
    return res.ok ? await res.blob() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Starts keeping a book on this device. Resolves when it is on the device; rejects with a readable
 * message if there is no room or storage is unavailable. Calling again for a book already being
 * downloaded returns that download.
 */
export async function keepBook(detail: BookDetail, source: "manual" | "auto" = "manual"): Promise<void> {
  if (!deviceSupported()) throw new Error("This browser can't keep books on the device. On iPhone, add the app to your Home Screen first.");
  const existing = running.get(detail.id);
  if (existing) return existing;
  const had = await getKept(detail.id);
  const have = had?.have;
  if (have && !isStale(have, detail.fileEtag)) {
    // Asking for a book a rule already keeps makes it yours: rules no longer remove it.
    if (source === "manual" && had?.source === "auto") await putKept({ ...had, source: "manual" });
    return;
  }
  // Persistence first: it is what stops the browser clearing the download when space runs low.
  try {
    emit({ persisted: (await navigator.storage.persist?.()) ?? null });
  } catch {
    emit({ persisted: false });
  }
  if (!have) {
    let est: StorageEstimate | undefined;
    try {
      est = await navigator.storage.estimate();
    } catch {
      // can't tell: go ahead
    }
    if (!hasRoom(detail.size, est)) throw new Error("Not enough space on this device for this book.");
  }
  void warmReaderCode(detail.format);
  const rec: KeptBook = (await getKept(detail.id)) ?? { id: detail.id, detail, keptAt: Date.now(), source };
  // A copy kept before sources existed counts as kept by hand.
  rec.source = source === "manual" || (rec.source ?? "manual") === "manual" ? "manual" : "auto";
  rec.detail = detail;
  rec.error = undefined;
  await putKept(rec);
  return start(detail.id);
}

/**
 * Loads the reader's code for a format now, so the service worker has stored it: the reader's engines
 * are separate files that are only fetched when a book of that format is first opened, which would
 * leave a kept book unreadable offline if it never was.
 */
async function warmReaderCode(format: string): Promise<void> {
  try {
    await import("foliate-js/view.js");
    if (format === "epub") await import("foliate-js/epub.js");
    if (format === "cbz") await import("foliate-js/comic-book.js");
    if (format === "pdf") {
      await import("pdfjs-dist");
      await fetch((await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default);
      // The JPEG 2000 and JBIG2 decoders (#114): a kept scan may need them with no connection.
      const { wasmUrl, wasmFiles } = await import("virtual:pdfjs-wasm");
      await Promise.all(wasmFiles.map((f) => fetch(wasmUrl + f)));
    }
  } catch {
    // best effort: the reader fetches them itself when it can
  }
}

function start(id: string): Promise<void> {
  const existing = running.get(id);
  if (existing) return existing;
  const ctl = new AbortController();
  aborts.set(id, ctl);
  setDownload(id, { phase: "running", progress: 0 });
  const p = (async () => {
    let failure: Error | null = null;
    for (let attempt = 0; attempt <= RETRIES; attempt++) {
      try {
        await download(id, ctl.signal);
        failure = null;
        break;
      } catch (e) {
        if (ctl.signal.aborted) return;
        failure = e as Error;
        // 401: the login page takes over and the download is resumed after signing in.
        if (failure.name === "QuotaExceededError" || /\(401\)|\b401\b/.test(failure.message)) break;
        const rec = await getKept(id);
        setDownload(id, { phase: "waiting", progress: progressOf(rec), error: failure.message });
        if (!navigator.onLine) await online(ctl.signal);
        else await sleep(1500 * 2 ** attempt, ctl.signal);
        if (ctl.signal.aborted) return;
        setDownload(id, { phase: "running", progress: progressOf(rec) });
      }
    }
    if (failure) {
      const rec = await getKept(id);
      if (rec) await putKept({ ...rec, error: failure.message });
      setDownload(id, { phase: "failed", progress: progressOf(rec), error: failure.name === "QuotaExceededError" ? "The device is out of space." : failure.message });
      throw failure;
    }
  })().finally(() => {
    running.delete(id);
    aborts.delete(id);
  });
  running.set(id, p);
  p.catch(() => {});
  return p;
}

const progressOf = (rec?: KeptBook) => (rec?.want ? rec.want.written / (rec.want.length || 1) : 0);

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });
}
function online(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      removeEventListener("online", done);
      signal.removeEventListener("abort", done);
      resolve();
    };
    addEventListener("online", done);
    signal.addEventListener("abort", done);
  });
}

/** One attempt: works out which version to fetch, resumes the partial file, and finishes the book. */
async function download(id: string, signal: AbortSignal): Promise<void> {
  const rec = await getKept(id);
  if (!rec) return; // removed meanwhile
  const url = api.fileUrl(id);
  let want = rec.want;
  // A partial copy of an older version is useless: start over when the server's file moved on.
  if (!want || want.etag !== rec.detail.fileEtag) {
    const head = await fetchPart(url, 0, 1, signal);
    if (!head.etag || !head.total) throw new Error("No ETag or size from the server");
    if (want) await removeDeviceFile(want.file);
    want = { etag: head.etag, length: head.total, file: deviceFileName(id, head.etag), written: 0 };
    rec.want = want;
    await putKept(rec);
  }
  const target = want;
  if (rec.have && rec.have.etag === target.etag) {
    // Already current (the file was rewritten to the same version, or a second tab finished it).
    rec.want = undefined;
    await putKept(rec);
    return;
  }
  const chunks = await openBook(id, target.etag, target.length, async (start, end) => {
    const part = await fetchPart(url, start, end, signal);
    if (part.etag !== target.etag) throw new StaleFileError("The book changed on the server");
    return part.data;
  });
  const writer = new DeviceWriter();
  try {
    // Resume from a whole block boundary: anything after it may be half written.
    const keep = Math.floor(target.written / BLOCK) * BLOCK;
    let at = Math.min(await writer.open(target.file, keep), keep);
    while (at < target.length) {
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      const end = Math.min(target.length, at + STEP);
      const data = await chunks.getRange(at, end, { store: false });
      await writer.write(at, data);
      at = end;
      target.written = at;
      setDownload(id, { phase: "running", progress: at / target.length });
      // Progress is saved now and then, so a reload resumes near here.
      if (Math.floor(at / STEP) % 8 === 0) await putKept({ ...(await requireRec(id)), want: target });
    }
  } catch (e) {
    if (e instanceof StaleFileError) {
      // Rewritten on the server mid-download: pick up its new details and go again from the start.
      const fresh = await api.book(id);
      const cur = await requireRec(id);
      await putKept({ ...cur, detail: fresh, want: undefined });
      await removeDeviceFile(target.file);
    }
    throw e;
  } finally {
    await writer.close().catch(() => {});
  }
  const cur = await requireRec(id);
  const old = cur.have;
  cur.have = { etag: target.etag, length: target.length, file: target.file };
  cur.want = undefined;
  cur.error = undefined;
  cur.cover = (await coverBlob(cur.detail)) ?? cur.cover;
  await putKept(cur);
  if (old && old.file !== cur.have.file) await removeDeviceFile(old.file);
  // The partial range cache for this book is now redundant with the full file.
  await dropRangeCache(id);
  setKept(id, true);
  setDownload(id, null);
}

async function requireRec(id: string): Promise<KeptBook> {
  const rec = await getKept(id);
  if (!rec) throw new DOMException("Removed", "AbortError");
  return rec;
}

/** Downloads a newer version if the server's file is not the one kept. Quiet: failures are ignored. */
export async function refreshIfStale(detail: BookDetail): Promise<void> {
  const rec = await getKept(detail.id);
  if (!rec?.have || !isStale(rec.have, detail.fileEtag) || !navigator.onLine) return;
  await keepBook(detail, rec.source ?? "manual").catch(() => {});
}

/** Picks up downloads that were cut off (reload, lost connection). Call at start and when back online. */
export async function resumeDownloads(): Promise<void> {
  if (!deviceSupported() || !navigator.onLine) return;
  for (const rec of await listKept()) if (rec.want && !running.has(rec.id)) void start(rec.id).catch(() => {});
}

/** Stops any download and deletes the file and its records. */
export async function removeDownload(id: string): Promise<void> {
  aborts.get(id)?.abort();
  await running.get(id)?.catch(() => {});
  const rec = await getKept(id);
  await deleteKept(id);
  for (const c of [rec?.have, rec?.want]) if (c) await removeDeviceFile(c.file);
  await dropRangeCache(id);
  setKept(id, false);
  setDownload(id, null);
}

/**
 * The book was deleted from the library: removes everything this device holds for it, the kept copy and
 * the blocks read online (the range cache), its cached highlights and notes, and changes still queued for it.
 */
export async function forgetBook(id: string): Promise<void> {
  await removeDownload(id).catch(() => {});
  await dropRangeCache(id).catch(() => {});
  await uncacheBook(id);
  await dropBookOps(id);
}

/** Removes every kept book, and any file the records no longer point to. */
export async function removeAllDownloads(): Promise<void> {
  for (const rec of await listKept()) await removeDownload(rec.id);
  for (const name of await listDeviceFiles()) await removeDeviceFile(name);
}

/** The kept books' details with their covers, for showing the library offline. */
export async function keptBooks(): Promise<{ detail: BookDetail; cover?: Blob; stale: boolean }[]> {
  return (await listKept()).filter((r) => r.have).map((r) => ({ detail: r.detail, cover: r.cover, stale: isStale(r.have, r.detail.fileEtag) }));
}

/**
 * The kept file to read this book from, or null to use the network. A copy older than the server's
 * file is only used offline (online, the current version is read while the new copy downloads).
 */
export async function deviceFileFor(book: Pick<BookDetail, "id" | "fileEtag">): Promise<File | null> {
  const have = (await getKept(book.id))?.have;
  if (!have || (isStale(have, book.fileEtag) && navigator.onLine)) return null;
  const file = await readDeviceFile(have.file);
  return file && file.size === have.length ? file : null;
}

/** Called with fresh details from the server: keeps the stored details current and refreshes a stale copy. */
export async function noteDetail(detail: BookDetail): Promise<void> {
  const rec = await getKept(detail.id);
  if (!rec) return;
  await putKept({ ...rec, detail });
  void refreshIfStale(detail);
}

/** The last library the server sent, kept so the shelves can be shown offline. */
export function saveLibrary(overview: LibraryOverview): void {
  void dbPut("sync", { key: "library", data: overview }).catch(() => {});
}

let coverUrls: string[] = [];

/**
 * The library as it can be shown with no connection: the last overview the server sent, with covers only
 * for books kept on this device (the others have no way to load one). Without a saved overview, just the
 * kept books on one shelf-less list. Null when there is nothing to show.
 */
export async function offlineLibrary(): Promise<LibraryOverview | null> {
  const kept = new Map((await keptBooks()).map((k) => [k.detail.id, k]));
  coverUrls.forEach((u) => URL.revokeObjectURL(u));
  coverUrls = [];
  const withCover = <T extends Book>(b: T): T => {
    const k = kept.get(b.id);
    if (!k?.cover) return { ...b, coverUrl: null };
    const url = URL.createObjectURL(k.cover);
    coverUrls.push(url);
    return { ...b, coverUrl: url };
  };
  const saved = (await dbGet<{ key: string; data: LibraryOverview }>("sync", "library").catch(() => undefined))?.data;
  if (saved) {
    const shelf = (s: Shelf): Shelf => ({ ...s, books: s.books.map(withCover) });
    return { ...saved, shelves: saved.shelves.map(shelf), virtualShelves: saved.virtualShelves.map(shelf), unshelved: saved.unshelved.map(withCover), suggestions: [], ai: false };
  }
  if (!kept.size) return null;
  return { shelves: [], virtualShelves: [], unshelved: [...kept.values()].map((k) => withCover(k.detail)), suggestions: [], ai: false };
}

/** The books on this device and how each got there (for the automatic rules). */
export async function keptSources(): Promise<Map<string, "manual" | "auto">> {
  return new Map((await listKept()).filter((r) => r.have || r.want).map((r) => [r.id, r.source ?? "manual"]));
}

/** Space the kept books take, and what the browser says this app stores in all. */
export async function deviceUsage(): Promise<{ books: number; bytes: number; usage?: number; quota?: number }> {
  const kept = (await listKept()).filter((r) => r.have);
  let est: StorageEstimate | undefined;
  try {
    est = await navigator.storage?.estimate?.();
  } catch {
    // unknown
  }
  return { books: kept.length, bytes: kept.reduce((n, r) => n + (r.have?.length ?? 0), 0), usage: est?.usage, quota: est?.quota };
}

/** Asks the browser again to keep this app's storage (it may say no, e.g. in an ordinary Safari tab). */
export async function requestPersistence(): Promise<boolean> {
  let ok = false;
  try {
    ok = (await navigator.storage.persist?.()) ?? false;
  } catch {
    // not allowed
  }
  emit({ persisted: ok });
  return ok;
}
