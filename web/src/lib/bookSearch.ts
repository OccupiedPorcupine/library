/** In-book search (#12): one shape for foliate-js formats and PDFs, so the panel doesn't care which. */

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
