/**
 * EPUB and CBZ on demand (#71): instead of downloading the whole file, the reader asks the server for the
 * archive's entry list, then loads each chapter, image or comic page as foliate-js asks for it.
 *
 * foliate's own EPUB and comic-book loaders are reused unchanged; only where the bytes come from differs
 * (`loadText` / `loadBlob` / `getSize`, the same three functions its zip loader provides). So CFIs, the TOC,
 * highlights, progress and in-book search behave exactly as with a whole file. Search walks every chapter
 * through `section.createDocument()`, which loads them one by one as it goes.
 *
 * `openRemoteBook` returns null whenever the entry routes refuse or fail (zip64, encrypted, damaged archive,
 * an old server, a network error before the book is up), and the caller then downloads the whole file as before.
 */

import { ahead as aheadPolicy } from "./perfDebug";

interface EntryInfo {
  name: string;
  size: number;
}
interface EntryList {
  entries: EntryInfo[];
  comment: string;
}
interface Loader {
  entries: { filename: string }[];
  loadText: (name: string) => Promise<string | null>;
  loadBlob: (name: string) => Promise<Blob | null>;
  getSize: (name: string) => number;
  getComment: () => Promise<string>;
}
interface Section {
  id: string;
  load: () => Promise<string>;
}
export interface RemoteBook {
  sections: Section[];
  destroy?: () => void;
  /** Warm the cache around section `index`. */
  prefetch?: (index: number) => void;
}

/** Entries kept in memory after use, so going back a page or chapter costs nothing. */
const KEEP_BYTES = 48 * 1024 * 1024;
/** Chapters (or pages) fetched ahead and behind the one being read. */
const AHEAD = 2;
const BEHIND = 1;

const entryUrl = (id: string, name: string) => `/api/books/${id}/entry/${name.split("/").map(encodeURIComponent).join("/")}`;

class EntryStore {
  private blobs = new Map<string, Promise<Blob>>();
  private sizes = new Map<string, number>();
  private kept = 0;
  constructor(
    private id: string,
    private sizeOf: Map<string, number>,
  ) {}

  get(name: string): Promise<Blob> {
    const hit = this.blobs.get(name);
    if (hit) {
      // Most recently used goes last, so eviction takes the oldest.
      this.blobs.delete(name);
      this.blobs.set(name, hit);
      return hit;
    }
    const p = fetch(entryUrl(this.id, name)).then((res) => {
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      return res.blob();
    });
    this.blobs.set(name, p);
    p.then(
      (blob) => {
        this.sizes.set(name, blob.size);
        this.kept += blob.size;
        this.evict(name);
      },
      () => this.blobs.delete(name),
    );
    return p;
  }

  /** Warm the cache; failures are ignored (the real request will report them). */
  prefetch(name: string) {
    if (this.sizeOf.has(name)) this.get(name).catch(() => {});
  }

  private evict(keep: string) {
    for (const [name] of this.blobs) {
      if (this.kept <= KEEP_BYTES) break;
      if (name === keep || !this.sizes.has(name)) continue;
      this.kept -= this.sizes.get(name)!;
      this.sizes.delete(name);
      this.blobs.delete(name);
    }
  }
}

async function makeLoader(id: string): Promise<Loader> {
  const res = await fetch(`/api/books/${id}/entries`);
  if (!res.ok) throw new Error(`entries: ${res.status}`);
  const list = (await res.json()) as EntryList;
  if (!list.entries?.length) throw new Error("entries: empty");
  const sizeOf = new Map(list.entries.map((e) => [e.name, e.size]));
  const store = new EntryStore(id, sizeOf);
  const loader: Loader & { store: EntryStore } = {
    store,
    entries: list.entries.map((e) => ({ filename: e.name })),
    loadText: async (name) => (sizeOf.has(name) ? (await store.get(name)).text() : null),
    loadBlob: async (name) => (sizeOf.has(name) ? store.get(name) : null),
    getSize: (name) => sizeOf.get(name) ?? 0,
    getComment: async () => list.comment ?? "",
  };
  return loader;
}

/** Fetches the neighbours of the section being read. Called when the reader moves, not when a section loads, so thumbnails don't trigger it. */
function addPrefetch(book: RemoteBook, warm: (s: Section) => void) {
  book.prefetch = (i) => {
    // The direction-aware look-ahead of experiment #75 when it is switched on (perfDebug.ts), else the fixed one.
    const [ahead, behind] = aheadPolicy?.span(i) ?? [AHEAD, BEHIND];
    for (let k = 1; k <= ahead; k++) if (book.sections[i + k]) warm(book.sections[i + k]!);
    for (let k = 1; k <= behind; k++) if (book.sections[i - k]) warm(book.sections[i - k]!);
  };
}

export async function openRemoteBook(book: { id: string; format: string; fileName: string }): Promise<RemoteBook | null> {
  if (book.format !== "epub" && book.format !== "cbz") return null;
  try {
    const loader = (await makeLoader(book.id)) as Loader & { store: EntryStore };
    if (book.format === "epub") {
      const { EPUB } = await import("foliate-js/epub.js");
      const epub = (await new EPUB(loader).init()) as RemoteBook;
      // The chapter's own text is fetched ahead; its images follow when it is laid out.
      addPrefetch(epub, (s) => loader.store.prefetch(s.id));
      return epub;
    }
    const { makeComicBook } = await import("foliate-js/comic-book.js");
    const comic = (await makeComicBook(loader, { name: book.fileName })) as RemoteBook;
    addPrefetch(comic, (s) => loader.store.prefetch(s.id));
    return comic;
  } catch {
    return null;
  }
}
