/** In-book search (#12): one shape for foliate-js formats and PDFs, so the panel doesn't care which. */
import { api } from "./api";

export interface SearchHit {
  id: string;
  /** Chapter or page, for grouping the list. */
  label: string;
  pre: string;
  match: string;
  post: string;
  /** What the engine jumps to: a CFI, or a page number for PDFs. */
  target: string;
}

export interface BookSearcher {
  /** Find `query`, reporting hits and progress (0 to 1) as it goes; stops quietly once `cancelled()`. */
  run(query: string, onHits: (hits: SearchHit[]) => void, onProgress: (fraction: number) => void, cancelled: () => boolean): Promise<void | { note: string }>;
  go(hit: SearchHit): void;
  /** Highlight the words of `query` on the pages as they are drawn; null removes them (PDFs, #70). */
  mark?(query: string | null): void;
  /** Remove the highlights a search left in the book. */
  clear(): void;
}

export const MAX_HITS = 300;
export const CONTEXT = 50;

/** Every place `needle` occurs in `text` (case-insensitively), with words either side. */
export function findInText(text: string, needle: string, label: string, target: string, max = 50): SearchHit[] {
  const hay = text.toLowerCase();
  const n = needle.toLowerCase();
  const out: SearchHit[] = [];
  if (!n) return out;
  let i = -1;
  while (out.length < max && (i = hay.indexOf(n, i + 1)) > -1) {
    const start = Math.max(0, i - CONTEXT);
    const end = i + n.length;
    out.push({
      id: `${target}:${i}`,
      label,
      pre: (start > 0 ? "…" : "") + text.slice(start, i),
      match: text.slice(i, end),
      post: text.slice(end, end + CONTEXT) + (end + CONTEXT < text.length ? "…" : ""),
      target,
    });
  }
  return out;
}

/** Scripts written without spaces between words: the server's word index can't find a word inside a run of them. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/**
 * EPUB search on the server (#71): the indices (in foliate's `book.sections`) of the sections that may
 * contain `query`, "none" for a book without text, or null to search every section in the browser as before
 * (not indexed yet, an old server, offline, or a query the word index can't answer for sure).
 */
export async function sectionsWithHits(bookId: string, query: string): Promise<Set<number> | "none" | null> {
  if (!/[\p{L}\p{N}]/u.test(query) || UNSPACED.test(query)) return null;
  try {
    const r = await api.bookSearch(bookId, query, AbortSignal.timeout(8000));
    if (r.state === "none") return "none";
    return r.state === "ready" ? new Set(r.hits.map((h) => h.page)) : null;
  } catch {
    return null;
  }
}

type Searchable = { createDocument?: () => unknown };
const ownCreate = new WeakMap<Searchable, Searchable["createDocument"]>();
let limitRun = 0;

/**
 * Makes foliate's `view.search()` load only the sections in `only`. Its book walk skips any section without
 * `createDocument`, so that is hidden on the others for the length of the search; CFIs, chapter labels,
 * highlights and `clearSearch()` all stay foliate's own. Returns the undo (a later search's limit wins).
 */
export function limitSearch(sections: Searchable[], only: Set<number>): () => void {
  const run = ++limitRun;
  sections.forEach((s, i) => {
    if (!ownCreate.has(s)) ownCreate.set(s, s.createDocument);
    s.createDocument = only.has(i) ? ownCreate.get(s) : undefined;
  });
  return () => {
    if (run === limitRun) sections.forEach((s) => (s.createDocument = ownCreate.get(s)));
  };
}
