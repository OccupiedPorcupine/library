/**
 * Instant reopen (#73): a picture of the page the reader was left on, kept on this device, shown
 * the moment the reader opens and faded out once the engine has drawn the real page.
 *
 * One snapshot per book, for the last few books. A snapshot is only shown when it still matches
 * the spot, theme, size and layout the reader is about to open with; otherwise swapping it for the
 * live page would jump.
 */

/** What an engine hands over: the pixels or markup of what's on screen, and the size of the stage it was taken in. */
export interface Capture {
  kind: "image" | "html";
  /** The stage (reader area) size in CSS pixels. A snapshot is only valid for the same size. */
  w: number;
  h: number;
  /** image: a WebP of the stage; html: the visible text of a reflowable page. */
  blob?: Blob | null | Promise<Blob | null>;
  html?: string;
}

export interface Snapshot {
  bookId: string;
  format: string;
  /** The reading spot it shows, the same string the reader keeps as this device's last position. */
  locator: string;
  /** Theme, size, mode: everything that changes how the page looks. */
  key: string;
  kind: Capture["kind"];
  /** The stage's box inside the reader, and the reader's own size: a snapshot only fits the same window. */
  w: number;
  h: number;
  top: number;
  vw: number;
  vh: number;
  blob?: Blob;
  html?: string;
  savedAt: number;
}

const DB = "library-snapshots";
const STORE = "snapshots";
/** Snapshots kept: the most recent books. */
export const KEEP = 20;

let dbp: Promise<IDBDatabase | null> | null = null;
const open = (): Promise<IDBDatabase | null> =>
  (dbp ??= new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "bookId" });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null); // private mode, or no IndexedDB
    }
  }));

const done = <T>(req: IDBRequest<T>): Promise<T | undefined> =>
  new Promise((resolve) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(undefined);
  });

export async function getSnapshot(bookId: string): Promise<Snapshot | null> {
  const db = await open();
  if (!db) return null;
  try {
    return (await done<Snapshot | undefined>(db.transaction(STORE).objectStore(STORE).get(bookId))) ?? null;
  } catch {
    return null;
  }
}

export async function putSnapshot(s: Snapshot): Promise<void> {
  const db = await open();
  if (!db) return;
  try {
    const store = db.transaction(STORE, "readwrite").objectStore(STORE);
    store.put(s);
    // Keep only the most recent few books.
    const all = (await done<Snapshot[]>(store.getAll())) ?? [];
    all
      .sort((a, b) => b.savedAt - a.savedAt)
      .slice(KEEP)
      .forEach((old) => store.delete(old.bookId));
  } catch {
    /* storage full or blocked: no snapshot is fine */
  }
}

export async function dropSnapshot(bookId: string): Promise<void> {
  const db = await open();
  if (!db) return;
  try {
    db.transaction(STORE, "readwrite").objectStore(STORE).delete(bookId);
  } catch {
    /* nothing to do */
  }
}

/** An <canvas> as a WebP (PNG where the browser can't encode WebP). */
export const canvasBlob = (c: HTMLCanvasElement): Promise<Blob | null> => new Promise((resolve) => c.toBlob((b) => resolve(b), "image/webp", 0.8));
