/**
 * Experiment #75, the cheapest policy to try: direction-aware fetching ahead. Loaded only with
 * `localStorage["reader:fetch-ahead"] = "direction"` (perfDebug.ts); the reader's fixed look-ahead is the default.
 *
 * Paging steadily forward (two or more steps of one page, or within/into the next chapter, in a row), it fetches
 * further ahead: PDF pages n+2 to n+AHEAD (n+1 is already drawn by the paged reader), and EPUB/CBZ chapters
 * i+1 to i+AHEAD with none behind. After a jump or going back it fetches only ±1.
 *
 * A PDF page is "fetched" by building its operator list (`page.getOperatorList()`): pdf.js reads the page's
 * content and images, so their bytes come over and stay in the chunk store and the worker, without drawing.
 * One page at a time and a moment after the move, so it doesn't compete with the page being drawn.
 */
import type { PDFDocumentProxy } from "pdfjs-dist";
import { perf } from "./perfDebug";

export interface FetchAhead {
  name: string;
  /** PDF (paged): the reader moved to page n. */
  pdfMoved(doc: PDFDocumentProxy, n: number): void;
  /** EPUB/CBZ: the reader is in section i; how many sections to fetch ahead and behind. */
  span(i: number): [ahead: number, behind: number];
}

/** How far ahead when paging steadily forward (pages or chapters); `reader:fetch-ahead-n` overrides it. */
const aheadCount = () => {
  const n = Number(localStorage.getItem("reader:fetch-ahead-n"));
  return n >= 1 && n <= 10 ? Math.round(n) : 4;
};
const DELAY_MS = 150;

/** Counts forward steps in a row; `same` says whether staying put (a turn within a chapter) keeps the streak. */
function tracker(same: boolean) {
  let last: number | null = null;
  let streak = 0;
  return (n: number) => {
    if (last !== null && (n === last + 1 || (same && n === last))) streak++;
    else streak = 0;
    last = n;
    return streak >= 2;
  };
}

export function directionAware(): FetchAhead {
  const pdfStep = tracker(false);
  const sectionStep = tracker(true);
  const done = new WeakMap<PDFDocumentProxy, Set<number>>();
  let chain: Promise<unknown> = Promise.resolve();
  let timer = 0;
  return {
    name: "direction",
    pdfMoved(doc, n) {
      if (!pdfStep(n)) return;
      const k = aheadCount();
      const have = done.get(doc) ?? new Set<number>();
      done.set(doc, have);
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        for (let p = n + 2; p <= Math.min(doc.numPages, n + k); p++) {
          if (have.has(p)) continue;
          have.add(p);
          chain = chain.then(async () => {
            const worked = perf?.working(String(p));
            try {
              await (await doc.getPage(p)).getOperatorList();
            } catch {
              have.delete(p);
            } finally {
              worked?.();
            }
          });
        }
      }, DELAY_MS);
    },
    span(i) {
      return sectionStep(i) ? [aheadCount(), 0] : [1, 1];
    },
  };
}
