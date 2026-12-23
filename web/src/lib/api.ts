import type { Annotation } from "./annotations";
import type { LabelInfo } from "./pageLabels";
import { notifyUnauthorized } from "./auth";
export interface Book {
  id: string;
  title: string;
  author: string | null;
  format: string;
  size: number;
  coverUrl: string | null;
  spineColor: string;
  progress: number;
  finishedAt: string | null;
  /** When the reading position was last saved (null if never read). */
  progressUpdatedAt?: string | null;
  addedAt: string;
  /** Page count when known (from metadata); used for spine thickness. */
  pageCount?: number | null;
  /** Set while the file is still moving (uploading now; downloading for offline later): 0 to 1. */
  transfer?: number;
  /** Tag names; set on books from the library overview. */
  tags?: string[];
  /** The original's format when the book is read from a converted EPUB (#15); `format` is then "epub". */
  convertedFrom?: string | null;
  /** The file was put into the books folder by hand, not uploaded: deleting the book leaves the file there. */
  fromFolder?: boolean;
}

/** What a storage scan found (#3). */
export interface ScanResult {
  imported: number;
  /** Already in the library (same content). */
  skipped: number;
  /** Files that can't be imported (DRM-protected, not the format their name says), with why. */
  rejected: { file: string; reason: string }[];
  /** Files that couldn't be read this time. */
  errors: { file: string; reason: string }[];
  /** How many files were still being copied in; they are added once the copy is done. */
  copying?: number;
  /** Files of books you deleted, left out. */
  deleted?: number;
}

export interface TocEntry {
  title: string;
  level: number;
  href?: string;
  page?: number;
}

export type FieldSource = "filename" | "file" | "estimate" | "ai" | "openlibrary" | "googlebooks" | "user";

export interface BookDetail extends Book {
  /** Where to resume (CFI, or "page:N" for PDFs) and the device that saved it. */
  locator?: string | null;
  progressDevice?: string | null;
  subtitle: string | null;
  series: string | null;
  seriesIndex: number | null;
  description: string | null;
  publisher: string | null;
  published: string | null;
  pageCount: number | null;
  language: string | null;
  isbn10: string | null;
  isbn13: string | null;
  subjects: string[];
  toc: TocEntry[];
  fileName: string;
  /** ETag of the stored file; keys the cached PDF chunks (#69). */
  fileEtag: string;
  sources: Partial<Record<string, FieldSource>>;
  metaCheckedAt: string | null;
  lookupPending: boolean;
  shelfIds: string[];
  tags: string[];
  /** Printed page numbers (PDFs, #76): where they come from and how many pages have one. */
  pageLabels?: Pick<LabelInfo, "source" | "pages" | "numbered" | "override"> | null;
  /** When the converted copy was made (#15): highlights, bookmarks and positions from before belong to the original. */
  convertedAt?: string | null;
  /** A conversion waiting, running or failed (#15), and why it failed. */
  convertState?: "queued" | "converting" | "failed" | null;
  convertError?: string | null;
}

export type MetadataPatch = Partial<
  Pick<
    BookDetail,
    "title" | "subtitle" | "author" | "series" | "seriesIndex" | "description" | "publisher" | "published" | "pageCount" | "language" | "isbn13" | "subjects"
  >
>;

export interface Shelf {
  id: string;
  name: string;
  position: number;
  books: Book[];
}

/**
 * A page of a PDF (#70), or a section of an EPUB (#71), that contains the search words, with the text
 * around the match. For an EPUB `page` is the section's index in foliate's `book.sections`.
 */
export interface PageTextHit {
  page: number;
  pre: string;
  match: string;
  post: string;
  /** EPUBs: the chapter the section belongs to. */
  chapter?: string;
}
export interface TextHit extends PageTextHit {
  book: Pick<Book, "id" | "title" | "author" | "coverUrl" | "spineColor">;
  /** EPUBs: where to open the book (the section's path). PDFs open at `page`. */
  at?: string;
}

/** A highlight (with its note) and the book it belongs to. */
export interface NoteHit {
  annotation: Annotation;
  /** `convertedAt`: read from a converted copy made then (#15); older highlights belong to the original. */
  book: Pick<Book, "id" | "title" | "author" | "coverUrl" | "spineColor"> & { convertedAt?: string | null };
}

export interface ShelfSuggestion {
  id: string;
  name: string;
  reason: string | null;
  bookIds: string[];
}

export interface LibraryOverview {
  shelves: Shelf[];
  /** Computed, read-only shelves: "Currently reading" and "Recently added". */
  virtualShelves: Shelf[];
  unshelved: Book[];
  /** New shelves the AI suggests, waiting for you to accept or dismiss. */
  suggestions: ShelfSuggestion[];
  /** Whether the server has an AI key set up. */
  ai: boolean;
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error((body as { error?: string }).error ?? `${res.status} ${res.statusText}`);
  }
  return res.json() as Promise<T>;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

/** A change the librarian proposes; nothing happens until it's confirmed. */
export interface ChatAction {
  type: "move_books" | "add_to_shelf" | "remove_from_shelf" | "create_shelf" | "rename_shelf" | "delete_shelf" | "open_book";
  bookIds: string[];
  shelfId: string | null;
  fromShelfId: string | null;
  name: string | null;
  summary: string;
}

export const api = {
  library: () =>
    fetch("/api/library")
      .then((r) => json<LibraryOverview>(r))
      // Saved so the shelves can be shown offline (#13).
      .then((d) => (void import("./deviceBooks").then((m) => m.saveLibrary(d)), d))
      // No connection: show what is kept on this device (#13).
      .catch(async (e) => {
        if (!(e instanceof TypeError)) throw e;
        const offline = await (await import("./deviceBooks")).offlineLibrary();
        if (!offline) throw e;
        return offline;
      }),

  /** Uploads files in one request, reporting bytes sent as it goes (fetch can't report upload progress). */
  upload: (
    files: File[],
    opts: {
      shelfId?: string;
      onProgress?: (loaded: number, total: number) => void;
      /** All bytes are on their way; the server is now reading the book. */
      onSent?: () => void;
      /** Aborting cancels the request. */
      signal?: AbortSignal;
    } = {},
  ) => {
    const form = new FormData();
    for (const f of files) form.append("file", f, f.name);
    const q = opts.shelfId ? `?shelf=${encodeURIComponent(opts.shelfId)}` : "";
    type Result = { results: { file: string; error?: string; status?: number; duplicate?: boolean; book?: Book }[] };
    return new Promise<Result>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/books${q}`);
      xhr.responseType = "json";
      xhr.upload.onprogress = (e) => e.lengthComputable && opts.onProgress?.(e.loaded, e.total);
      xhr.upload.onload = () => opts.onSent?.();
      xhr.onabort = () => reject(new DOMException("Cancelled", "AbortError"));
      opts.signal?.addEventListener("abort", () => xhr.abort(), { once: true });
      if (opts.signal?.aborted) return reject(new DOMException("Cancelled", "AbortError"));
      xhr.onload = () => {
        if (xhr.status === 401) notifyUnauthorized("/api/books");
        const body = xhr.response as (Result & { error?: string }) | null;
        if (xhr.status >= 200 && xhr.status < 300 && body) resolve(body);
        // The status goes with the error: 415/422 mean the file itself can't be imported (#3).
        else if (xhr.status === 413) reject(Object.assign(new Error(body?.error ?? "too large to upload (over the size limit)"), { status: 413 }));
        else reject(Object.assign(new Error(body?.error ?? `${xhr.status} ${xhr.statusText || "Upload failed"}`), { status: xhr.status }));
      };
      xhr.onerror = () => reject(new Error("Network error"));
      xhr.send(form);
    });
  },

  createShelf: (name: string) =>
    fetch("/api/shelves", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    }).then((r) => json<{ id: string }>(r)),

  book: (id: string) =>
    fetch(`/api/books/${id}`)
      .then((r) => json<BookDetail>(r))
      // No connection: the details stored with a kept book (#13).
      .catch(async (e) => {
        if (!(e instanceof TypeError)) throw e;
        const kept = await (await import("./deviceRecords")).getKept(id);
        if (!kept) throw e;
        return kept.detail;
      }),

  updateMetadata: (id: string, patch: MetadataPatch) =>
    fetch(`/api/books/${id}/metadata`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }).then((r) => json<BookDetail>(r)),

  refreshMetadata: (id: string) => fetch(`/api/books/${id}/metadata/refresh`, { method: "POST" }).then((r) => json<BookDetail>(r)),

  setCover: (id: string, file: File) => {
    const form = new FormData();
    form.append("cover", file, file.name);
    return fetch(`/api/books/${id}/cover`, { method: "PUT", body: form }).then((r) => json<BookDetail>(r));
  },

  /**
   * Deletes the book on the server, with its highlights, notes and bookmarks. An uploaded file is deleted; one
   * put into the books folder by hand stays there. Needs a connection: it is never queued for later.
   */
  deleteBook: (id: string) =>
    fetch(`/api/books/${id}`, { method: "DELETE" }).then(
      async (r) => {
        if (!r.ok) await json(r);
      },
      (e: unknown) => {
        throw e instanceof TypeError ? new Error("You’re offline. Deleting a book needs a connection.") : e;
      },
    ),

  /** Move books to a shelf (from one shelf, or none for an add). `to: null` takes them off `from`. */
  moveBooks: (bookIds: string[], to: string | null, from?: string | null, position?: number) =>
    fetch("/api/books/move", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bookIds, to, from: from ?? null, position }),
    }).then((r) => json<{ ok: true }>(r)),

  /** Ranked library search (prefix matching) plus matching highlights. Empty q lists books by the filters alone. */
  search: (q: string, filters: { format?: string; status?: string } = {}, signal?: AbortSignal) => {
    const p = new URLSearchParams({ q });
    if (filters.format) p.set("format", filters.format);
    if (filters.status) p.set("status", filters.status);
    return fetch(`/api/search?${p}`, { signal }).then((r) => json<{ books: Book[]; notes: NoteHit[]; text?: TextHit[] }>(r));
  },
  /** The printed page numbers of a PDF, and the owner's correction (#76). */
  pageLabels: (id: string) => fetch(`/api/books/${id}/page-labels`).then((r) => json<LabelInfo>(r)),
  setPageLabels: (id: string, first: number, roman: boolean) =>
    fetch(`/api/books/${id}/page-labels`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ first, roman }) }).then((r) => json<LabelInfo>(r)),
  clearPageLabels: (id: string) => fetch(`/api/books/${id}/page-labels`, { method: "DELETE" }).then((r) => (r.ok ? undefined : Promise.reject(new Error(`${r.status}`)))),
  /**
   * Search inside one PDF (#70) or EPUB (#71) on the server. `state` is "pending" before its text is
   * extracted, "none" when it has none. EPUB hits are every matching section, in book order.
   */
  bookSearch: (id: string, q: string, signal?: AbortSignal) =>
    fetch(`/api/books/${id}/search?${new URLSearchParams({ q })}`, { signal }).then((r) => json<{ state: "ready" | "pending" | "none"; hits: PageTextHit[] }>(r)),
  /** Every highlight with its book, optionally filtered by text, colour or book. */
  notes: (opts: { q?: string; color?: string; book?: string } = {}, signal?: AbortSignal) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(opts)) if (v) p.set(k, v);
    return fetch(`/api/notes?${p}`, { signal }).then((r) => json<{ notes: NoteHit[] }>(r));
  },

  tags: () => fetch("/api/tags").then((r) => json<{ id: string; name: string; count: number }[]>(r)),
  addTag: (id: string, name: string) =>
    fetch(`/api/books/${id}/tags`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    }).then((r) => json<{ tags: string[] }>(r)),
  removeTag: (id: string, name: string) =>
    fetch(`/api/books/${id}/tags/${encodeURIComponent(name)}`, { method: "DELETE" }).then((r) => json<{ tags: string[] }>(r)),
  /** Adds and/or removes tags on many books at once. */
  bulkTags: (bookIds: string[], add: string[], remove: string[] = []) =>
    fetch("/api/books/tags", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bookIds, add, remove }),
    }).then((r) => json<{ ok: true }>(r)),

  setBookShelves: (id: string, shelfIds: string[]) =>
    fetch(`/api/books/${id}/shelves`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ shelfIds }),
    }).then((r) => json<{ ok: true }>(r)),

  renameShelf: (id: string, name: string) =>
    fetch(`/api/shelves/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    }).then((r) => json<{ ok: true }>(r)),

  deleteShelf: (id: string) =>
    fetch(`/api/shelves/${id}`, { method: "DELETE" }).then((r) => {
      if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
    }),

  reorderShelves: (ids: string[]) =>
    fetch("/api/shelves/order", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids }),
    }).then((r) => json<{ ok: true }>(r)),

  chat: (messages: ChatMessage[]) =>
    fetch("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages }),
    }).then((r) => json<{ reply: string; actions: ChatAction[] }>(r)),

  applyChatAction: (action: ChatAction) =>
    fetch("/api/chat/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action }),
    }).then((r) => json<{ ok: true; openBookId?: string; shelfId?: string }>(r)),

  /** Imports files put into storage without an upload (#3). The server also does this on a timer. */
  scanLibrary: () => fetch("/api/library/scan", { method: "POST" }).then((r) => json<ScanResult>(r)),

  sortLibrary: () =>
    fetch("/api/library/sort", { method: "POST" }).then((r) => json<{ placed: number; suggestions: ShelfSuggestion[] }>(r)),

  acceptSuggestion: (id: string, name?: string) =>
    fetch(`/api/shelf-suggestions/${id}/accept`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(name ? { name } : {}),
    }).then((r) => json<{ id: string; name: string }>(r)),

  dismissSuggestion: (id: string) =>
    fetch(`/api/shelf-suggestions/${id}`, { method: "DELETE" }).then((r) => {
      if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
    }),

  /** `keepalive` lets the request finish while the page is closing (a tab hidden or shut). */
  setProgress: (id: string, progress: number, extra: { locator?: string; device?: string; at?: string } = {}, keepalive = false) =>
    fetch(`/api/books/${id}/progress`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ progress, ...extra }),
      keepalive,
    }).then((r) => json<Book>(r)),

  setFinished: (id: string, finished: boolean, device?: string) =>
    fetch(`/api/books/${id}/finished`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ finished, device }),
    }).then((r) => json<Book>(r)),

  fileUrl: (id: string) => `/api/books/${id}/file`,
};
