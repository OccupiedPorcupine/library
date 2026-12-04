import { api } from "./api";

/*
 * Upload queue (#22): one request per file, a few at a time, each with its own progress, result and
 * cancel. This file is small and stays in the main bundle; the panel that shows it loads on demand.
 */
export type UploadStatus = "queued" | "uploading" | "processing" | "added" | "duplicate" | "failed" | "cancelled";

export interface UploadItem {
  id: number;
  file: File;
  /** Shelf to put the book on straight away (a drop onto a shelf). */
  shelfId?: string;
  status: UploadStatus;
  /** Bytes sent so far. */
  loaded: number;
  /** Bytes in the request (the file plus a little multipart framing). */
  total: number;
  error?: string;
  /** The server turned the file itself away (unsupported or DRM-protected, #3): trying again won't help. */
  rejected?: boolean;
  bookId?: string;
  /** The book's title once the server has read it. */
  title?: string;
}

const CONCURRENCY = 3;
/** 415 (not a supported book) and 422 (DRM-protected) are about the file, not the connection. */
const isRejection = (status: number | undefined) => status === 415 || status === 422;
export const isActive = (s: UploadStatus) => s === "queued" || s === "uploading" || s === "processing";

let nextId = 1;
let items: UploadItem[] = [];
const listeners = new Set<() => void>();
const idleListeners = new Set<(added: number) => void>();
const controllers = new Map<number, AbortController>();
let addedSinceIdle = 0;

function set(next: UploadItem[]) {
  items = next;
  listeners.forEach((l) => l());
}
function patch(id: number, p: Partial<UploadItem>) {
  set(items.map((it) => (it.id === id ? { ...it, ...p } : it)));
}

async function run(id: number) {
  const it = items.find((x) => x.id === id);
  if (!it) return;
  const ctl = new AbortController();
  controllers.set(id, ctl);
  patch(id, { status: "uploading", loaded: 0, error: undefined });
  try {
    const { results } = await api.upload([it.file], {
      shelfId: it.shelfId,
      signal: ctl.signal,
      onProgress: (loaded, total) => patch(id, { loaded, total }),
      onSent: () => patch(id, { status: "processing" }),
    });
    const r = results[0];
    if (!r) patch(id, { status: "failed", error: "The server sent no result" });
    else if (r.error) patch(id, { status: "failed", error: r.error, rejected: isRejection(r.status) });
    else {
      if (!r.duplicate) addedSinceIdle++;
      patch(id, { status: r.duplicate ? "duplicate" : "added", loaded: it.total, bookId: r.book?.id, title: r.book?.title });
    }
  } catch (e) {
    if (ctl.signal.aborted) patch(id, { status: "cancelled" });
    else patch(id, { status: "failed", error: (e as Error).message, rejected: isRejection((e as { status?: number }).status) });
  } finally {
    controllers.delete(id);
    pump();
  }
}

/** Starts queued files until the limit is reached; tells listeners when everything has settled. */
function pump() {
  let running = items.filter((i) => i.status === "uploading" || i.status === "processing").length;
  for (const it of items) {
    if (running >= CONCURRENCY) break;
    if (it.status === "queued" && !controllers.has(it.id)) {
      running++;
      void run(it.id);
    }
  }
  if (!items.some((i) => isActive(i.status)) && items.length) {
    const added = addedSinceIdle;
    addedSinceIdle = 0;
    idleListeners.forEach((l) => l(added));
  }
}

export const uploads = {
  subscribe(l: () => void) {
    listeners.add(l);
    return () => void listeners.delete(l);
  },
  getSnapshot: () => items,
  /** Called whenever the queue empties, with how many new books were added in that run. */
  onIdle(l: (added: number) => void) {
    idleListeners.add(l);
    return () => void idleListeners.delete(l);
  },
  add(files: File[], shelfId?: string) {
    if (!files.length) return;
    // A finished batch makes way for a new one.
    const keep = items.some((i) => isActive(i.status)) ? items : [];
    set([...keep, ...files.map((file): UploadItem => ({ id: nextId++, file, shelfId, status: "queued", loaded: 0, total: file.size }))]);
    pump();
  },
  /** Cancels a file that is waiting or on its way. */
  cancel(id: number) {
    const ctl = controllers.get(id);
    if (ctl) return ctl.abort();
    if (items.find((i) => i.id === id)?.status === "queued") {
      patch(id, { status: "cancelled" });
      pump();
    }
  },
  cancelAll() {
    set(items.map((i) => (i.status === "queued" ? { ...i, status: "cancelled" } : i)));
    controllers.forEach((c) => c.abort());
    pump();
  },
  /** Tries a failed or cancelled file again, on its own. */
  retry(id: number) {
    patch(id, { status: "queued", loaded: 0, error: undefined, rejected: undefined });
    pump();
  },
  /** Empties the list (only finished files; running ones stay). */
  clear() {
    set(items.filter((i) => isActive(i.status)));
  },
};
