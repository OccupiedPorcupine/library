/**
 * A text PDF as a book foliate-js can lay out (#16), the way TXT and Markdown are (`textBook.ts`):
 * sections of consecutive pages whose HTML is made only when foliate opens them. Each section reads its
 * pages' text with pdf.js (`getTextContent()`, which fetches only those pages' bytes through the range
 * loader, #69) and rebuilds paragraphs from it (`pdfReflow.ts`). The next section is made ahead.
 *
 * Why in the browser and not from the server's page text (#70): the server keeps each page as one
 * line of plain text for search, without line breaks, positions or font sizes, which are exactly what
 * paragraphs, headings and running headers are worked out from. pdf.js in the browser has them, works
 * offline from a kept copy, and costs about one page of work per page read.
 *
 * Navigation: "page:N" resolves to the section holding page N and the marker where its text starts.
 */
import type { PDFDocumentProxy } from "pdfjs-dist";
import { blocksToHtml, markerId, planSections, reflowPages, runFromItem, sectionOf, type PageText, type TextRun } from "./pdfReflow";

export interface ReflowSection {
  id: string;
  /** First and last physical page. */
  pages: [number, number];
  load: () => Promise<string>;
  unload: () => void;
  size: number;
  linear: "yes";
  createDocument: () => Promise<Document>;
}

export interface ReflowBook {
  metadata: { title: string; language?: string };
  dir: "ltr";
  rendition: Record<string, never>;
  sections: ReflowSection[];
  toc: never[];
  plan: [number, number][];
  resolveHref: (href: string) => { index: number; anchor?: (doc: Document) => Element | null } | null;
  splitTOCHref: (href: string) => [string, null];
  getTOCFragment: (doc: Document) => HTMLElement;
  /** Make the sections around `index` ahead of time. */
  prefetch: (index: number) => void;
  destroy: () => void;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** One page's text runs, its corner moved to 0,0. */
async function pageText(doc: PDFDocumentProxy, n: number): Promise<PageText> {
  const page = await doc.getPage(n);
  try {
    const [x0 = 0, y0 = 0, x1 = 612, y1 = 792] = page.view;
    const content = await page.getTextContent();
    const runs = content.items.map((it) => runFromItem(it, [x0, y0])).filter((r): r is TextRun => !!r);
    return { page: n, width: x1 - x0, height: y1 - y0, runs };
  } catch {
    return { page: n, width: 612, height: 792, runs: [] }; // one broken page doesn't stop the section
  } finally {
    page.cleanup();
  }
}

/** `breaks`: pages where chapters start (from the outline), so sections begin there. */
export function makeReflowBook(doc: PDFDocumentProxy, opts: { title: string; language?: string | null; breaks?: number[] }): ReflowBook {
  const plan = planSections(doc.numPages, opts.breaks);
  const html = new Map<number, Promise<string>>();
  const urls = new Map<number, string>();
  let gone = false;

  const make = (i: number): Promise<string> => {
    const hit = html.get(i);
    if (hit) return hit;
    const [from, to] = plan[i]!;
    const p = (async () => {
      const pages: PageText[] = [];
      const t0 = performance.now();
      // One page after another: pdf.js asks for each page's bytes as it needs them.
      for (let n = from; n <= to && !gone; n++) pages.push(await pageText(doc, n));
      const t1 = performance.now();
      const body = blocksToHtml(reflowPages(pages));
      // For measuring (DevTools' Performance panel): reading the pages' text, then rebuilding the paragraphs.
      performance.measure?.(`reflow ${from}-${to} text`, { start: t0, end: t1 });
      performance.measure?.(`reflow ${from}-${to} layout`, { start: t1 });
      const label = from === to ? `Page ${from}` : `Pages ${from}–${to}`;
      return `<!doctype html><html${opts.language ? ` lang="${esc(opts.language)}"` : ""}><head><meta charset="utf-8"><title>${esc(label)}</title></head><body>${body}</body></html>`;
    })();
    html.set(i, p);
    p.catch(() => html.delete(i));
    return p;
  };

  const sections: ReflowSection[] = plan.map((pages, i) => ({
    id: `s${i}`,
    pages,
    load: async () => {
      const cached = urls.get(i);
      if (cached) return cached;
      const url = URL.createObjectURL(new Blob([await make(i)], { type: "text/html" }));
      urls.set(i, url);
      return url;
    },
    unload: () => {
      const u = urls.get(i);
      if (u) URL.revokeObjectURL(u);
      urls.delete(i);
    },
    // Sized by page count, so foliate's own idea of progress follows the pages.
    size: (pages[1] - pages[0] + 1) * 1500,
    linear: "yes",
    createDocument: async () => new DOMParser().parseFromString(await make(i), "text/html"),
  }));

  return {
    metadata: { title: opts.title, language: opts.language ?? undefined },
    dir: "ltr",
    rendition: {},
    sections,
    toc: [],
    plan,
    resolveHref: (href) => {
      const m = /^page:(\d+)$/.exec(href);
      if (m) {
        const n = Math.min(doc.numPages, Math.max(1, Number(m[1])));
        return { index: sectionOf(plan, n), anchor: (d: Document) => d.getElementById(markerId(n)) };
      }
      const s = /^s(\d+)$/.exec(href);
      return s && plan[Number(s[1])] ? { index: Number(s[1]) } : null;
    },
    splitTOCHref: (href) => [href, null],
    getTOCFragment: (d) => d.documentElement,
    prefetch: (i) => {
      if (plan[i + 1]) void make(i + 1).catch(() => {});
    },
    destroy: () => {
      gone = true;
      sections.forEach((s) => s.unload());
      html.clear();
    },
  };
}
