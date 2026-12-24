import { useCallback, useEffect, useRef, useState } from "react";
import type { FoliateView } from "foliate-js/view.js";
import { api, type BookDetail } from "../lib/api";
import { findInText, MAX_HITS, type BookSearcher } from "../lib/bookSearch";
import type { PageLabels } from "../lib/pageLabels";
import { pageOnScreen } from "../lib/pdfReflow";
import type { ReflowBook } from "../lib/pdfReflowBook";
import { type PinchHandlers, type Point, watchPinch } from "../lib/pinch";
import type { ResolvedTheme } from "../lib/readerTheme";
import { FONT_STACK, MARGINS, type Typography } from "../lib/typography";
import { wheelSwipe } from "../lib/wheelSwipe";
import { serial, type ThumbSource } from "./ThumbStrip";
import { REFLOW_NOTE } from "./ReflowToggle";

/**
 * A PDF's text reflowed (#16), laid out by foliate-js like an EPUB so the reader's font, size, margins,
 * theme and paged/scrolled layout all apply. Progress stays on physical pages (#77): what is reported,
 * saved and bookmarked is the PDF page whose text is on screen, and "page N" opens at the start of page
 * N's text. Highlights stay in page view; selecting text here says so.
 */
interface Props {
  book: BookDetail;
  /** Physical page to open at. */
  start: string | null;
  goRef: React.MutableRefObject<(target: string) => void>;
  seekRef: React.MutableRefObject<(fraction: number) => void>;
  searchRef: React.MutableRefObject<BookSearcher | null>;
  thumbRef: React.MutableRefObject<ThumbSource | null>;
  onReport: (fraction: number, resumeAt: string, label?: string, page?: { page: number; pages: number }) => void;
  onError: (msg: string) => void;
  onReady: () => void;
  /** Text size, 1 = default. */
  zoom: number;
  pinch: () => PinchHandlers;
  zoomKey: (e: KeyboardEvent) => void;
  typo: Typography;
  theme: ResolvedTheme;
  labels: PageLabels | null;
  /** The reader's stylesheet for a book's pages (theme, size, typography). */
  css: (theme: ResolvedTheme, size: number, t: Typography) => string;
}

type PdfDoc = import("pdfjs-dist").PDFDocumentProxy;

const NOTE_KEY = "reader:reflow-note";
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** What reflowed text needs on top of the reader's book styles. "Book" font means the reader's serif here. */
const REFLOW_CSS = `
  body { font-family: ${FONT_STACK.serif}; }
  p { margin: 0 0 0.75em; }
  h1, h2, h3 { line-height: 1.25 !important; margin: 1.4em 0 0.6em; font-weight: 600; break-after: avoid; }
  h1 { font-size: 1.6em; }
  h2 { font-size: 1.3em; }
  h3 { font-size: 1.1em; }
  .reflow-note { font-size: 0.85em; opacity: 0.8; }
  .reflow-blank { font-size: 0.8em; font-style: italic; opacity: 0.55; text-align: center !important; margin: 1.5em 0; }
`;

export function PdfReflowView({ book, start, goRef, seekRef, searchRef, thumbRef, onReport, onError, onReady, zoom, pinch, zoomKey, typo, theme, labels, css }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<FoliateView | null>(null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const typeRef = useRef(typo);
  typeRef.current = typo;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const labelsRef = useRef(labels);
  labelsRef.current = labels;
  // A page just jumped to: reported while its start is on screen, even if another page's end shares it.
  const pinned = useRef<number | null>(null);
  const [note, setNote] = useState(() => {
    try {
      return !localStorage.getItem(NOTE_KEY);
    } catch {
      return false;
    }
  });
  const [hint, setHint] = useState(false);
  const hinted = useRef(false);
  useEffect(() => {
    if (!hint) return;
    const t = setTimeout(() => setHint(false), 3500);
    return () => clearTimeout(t);
  }, [hint]);
  const closeNote = () => {
    setNote(false);
    try {
      localStorage.setItem(NOTE_KEY, "1");
    } catch {
      /* private mode */
    }
  };

  const styles = () => css(themeRef.current, zoomRef.current, typeRef.current) + REFLOW_CSS;
  // The page last reported, and whether its start was on screen.
  const shown = useRef<{ page: number; start: boolean } | null>(null);
  // A new size or typography re-lays the text out: go back to where the reader was a beat later (once
  // foliate has applied it), to the start of the page if that was on screen, else to the same words.
  const settle = (view: FoliateView) => {
    const was = shown.current;
    const at = view.lastLocation?.cfi;
    window.setTimeout(() => {
      if (viewRef.current !== view) return;
      if (was?.start) (pinned.current = was.page), void view.goTo(`page:${was.page}`);
      else if (at) void view.goTo(at);
    }, 150);
  };
  // Typography: margins and flow are renderer attributes, the rest the stylesheet.
  const applied = useRef(typo);
  useEffect(() => {
    const view = viewRef.current;
    const r = view?.renderer;
    if (applied.current === typo || !view || !r?.setStyles) return;
    applied.current = typo;
    const m = MARGINS[typo.margin];
    r.setAttribute("margin", `${m.margin}px`);
    r.setAttribute("max-inline-size", `${m.maxInline}px`);
    r.setAttribute("flow", typo.flow);
    r.setStyles(styles());
    settle(view);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typo]);
  useEffect(() => {
    viewRef.current?.renderer?.setStyles?.(styles());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme]);
  const sized = useRef(zoom);
  useEffect(() => {
    const view = viewRef.current;
    if (sized.current === zoom || !view?.renderer?.setStyles) return;
    sized.current = zoom;
    view.renderer.setStyles(styles());
    settle(view);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom]);

  const turn = useCallback((side: -1 | 1) => {
    const view = viewRef.current;
    if (!view) return;
    pinned.current = null;
    void (side < 0 ? view.goLeft() : view.goRight());
  }, []);

  useEffect(() => {
    let cancelled = false;
    let doc: PdfDoc | null = null;
    let rb: ReflowBook | null = null;
    const host = hostRef.current!;
    const keyTurn = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.target instanceof HTMLElement && e.target.closest("input, textarea, .reader__toc, [role=menu]")) return;
      if (e.key === " " && e.target instanceof HTMLElement && e.target.closest("button")) return;
      if (e.key === "ArrowLeft" || e.key === "PageUp") (e.preventDefault(), turn(-1));
      if (e.key === "ArrowRight" || e.key === "PageDown" || e.key === " ") (e.preventDefault(), turn(1));
    };
    const pageKeys = (e: KeyboardEvent) => (zoomKey(e), keyTurn(e));
    const swipe = wheelSwipe(turn);
    host.addEventListener("wheel", swipe, { passive: false });
    document.addEventListener("keydown", keyTurn);

    (async () => {
      const pdfjs = await import("pdfjs-dist");
      const worker = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
      pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
      // The same range loader as page view (#69): only the pages read are fetched, and kept.
      const loaded = await pdfjs.getDocument(await (await import("../lib/pdfLoad")).pdfSource(book.id, book.fileEtag)).promise;
      if (cancelled) return void loaded.loadingTask.destroy();
      doc = loaded;
      const pages = loaded.numPages;
      const top = Math.min(...book.toc.map((t) => t.level));
      const breaks = book.toc.filter((t) => t.level === top && t.page).map((t) => t.page!);
      const { makeReflowBook } = await import("../lib/pdfReflowBook");
      rb = makeReflowBook(loaded, { title: book.title, language: book.language, breaks });
      await import("foliate-js/view.js");
      if (cancelled) return;
      const view = document.createElement("foliate-view") as FoliateView;
      view.className = "reader__foliate";
      host.append(view);
      viewRef.current = view;
      const reflow = rb;

      const report = (page: number) => {
        const label = [...book.toc].reverse().find((t) => t.page != null && t.page <= page)?.title;
        const shown = labelsRef.current?.of(page);
        const where = shown && shown !== String(page) ? `p. ${shown} (${page} of ${pages})` : `Page ${page} of ${pages}`;
        onReport(pages > 1 ? (page - 1) / (pages - 1) : 1, String(page), label ? `${label} · p. ${shown || page}` : where, { page, pages });
      };
      const goToPage = (n: number) => {
        const p = Math.min(pages, Math.max(1, Math.round(n) || 1));
        pinned.current = p;
        return view.goTo(`page:${p}`);
      };

      view.addEventListener("relocate", (e) => {
        const d = (e as CustomEvent<{ range?: Range; section?: { current: number } }>).detail;
        const index = d.section?.current ?? 0;
        reflow.prefetch(index);
        const first = reflow.plan[index]?.[0] ?? 1;
        let page = first;
        const range = d.range;
        const sectionDoc = range?.startContainer.ownerDocument;
        if (range && sectionDoc) {
          const markers = [...sectionDoc.querySelectorAll<HTMLElement>("[data-page]")].map((el) => ({ page: Number(el.dataset.page), at: range.comparePoint(el, 0) as -1 | 0 | 1 }));
          page = pageOnScreen(markers, first, pinned.current);
          shown.current = { page, start: markers.some((m) => m.page === page && m.at === 0) };
        } else shown.current = { page, start: false };
        if (page !== pinned.current) pinned.current = null;
        onReady();
        report(page);
      });
      view.addEventListener("load", (e) => {
        const d = (e as CustomEvent<{ doc: Document }>).detail.doc;
        d.addEventListener("keydown", pageKeys);
        d.addEventListener("wheel", swipe, { passive: false });
        // Highlights live on the PDF's pages; say so once when text is selected here.
        d.addEventListener("selectionchange", () => {
          const sel = d.getSelection();
          if (!hinted.current && sel && !sel.isCollapsed && sel.toString().trim()) (hinted.current = true), setHint(true);
        });
        const frame = d.defaultView?.frameElement as HTMLElement | null | undefined;
        const onScreen = (at?: Point) => {
          if (!at || !frame) return at;
          const r = frame.getBoundingClientRect();
          const k = r.width / (frame.offsetWidth || 1);
          return { x: r.left + at.x * k, y: r.top + at.y * k };
        };
        const h = pinch();
        watchPinch(d, { onChange: (s, at) => h.onChange(s, onScreen(at)), onEnd: (s, at) => h.onEnd(s, onScreen(at)) });
      });

      await view.open(reflow);
      if (cancelled) return;
      if (!reducedMotion()) view.renderer.setAttribute("animated", "");
      const m = MARGINS[typeRef.current.margin];
      view.renderer.setAttribute("max-inline-size", `${m.maxInline}px`);
      view.renderer.setAttribute("margin", `${m.margin}px`);
      view.renderer.setAttribute("gap", "6%");
      if (typeRef.current.flow === "scrolled") view.renderer.setAttribute("flow", "scrolled");
      view.renderer.setStyles?.(styles());
      sized.current = zoomRef.current;
      applied.current = typeRef.current;

      goRef.current = (t) => void goToPage(Number(t));
      seekRef.current = (f) => void goToPage(Math.round(f * (pages - 1)) + 1);
      searchRef.current = makeSearch(book.id, loaded, labelsRef, (n) => void goToPage(n));
      thumbRef.current = makeThumbs(book.id, loaded, (n) => void goToPage(n));

      const at = Math.min(pages, Math.max(1, Number(start) || 1));
      pinned.current = at;
      await view.init({ lastLocation: `page:${at}` });
    })().catch((e: Error) => !cancelled && onError(e.message));

    return () => {
      cancelled = true;
      host.removeEventListener("wheel", swipe);
      document.removeEventListener("keydown", keyTurn);
      viewRef.current?.close();
      viewRef.current?.remove();
      viewRef.current = null;
      searchRef.current = null;
      thumbRef.current = null;
      rb?.destroy();
      void doc?.loadingTask.destroy();
    };
    // Open once per book; later jumps go through goRef.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id]);

  return (
    <div className="reader__paged">
      <button type="button" className="reader__turn reader__turn--prev" aria-label="Previous page" onClick={() => turn(-1)} />
      <div className="reader__host" ref={hostRef} />
      <button type="button" className="reader__turn reader__turn--next" aria-label="Next page" onClick={() => turn(1)} />
      {note && (
        <div className="reflow-banner" role="note">
          <span>{REFLOW_NOTE}</span>
          <button type="button" className="btn" onClick={closeNote}>
            Got it
          </button>
        </div>
      )}
      {hint && (
        <div className="reader__toast" role="status">
          Highlights and notes are made in page view.
        </div>
      )}
    </div>
  );
}

/** Search: the server's page index when it has one (#70), else each page's text read here. Hits go to their page. */
function makeSearch(bookId: string, doc: PdfDoc, labels: React.MutableRefObject<PageLabels | null>, go: (page: number) => void): BookSearcher {
  const texts = new Map<number, string>();
  const name = (n: number) => `Page ${labels.current?.short(n) ?? n}`;
  return {
    async run(query, onHits, onProgress, cancelled) {
      try {
        const r = await api.bookSearch(bookId, query);
        if (cancelled()) return;
        if (r.state === "none") return { note: "This PDF has no searchable text." };
        if (r.state === "ready") {
          onHits([...r.hits].sort((a, b) => a.page - b.page).map((h) => ({ id: `p${h.page}`, label: name(h.page), pre: h.pre, match: h.match, post: h.post, target: String(h.page) })));
          return onProgress(1);
        }
      } catch {
        /* offline, or not indexed yet: read the pages here */
      }
      const q = query.replace(/\s+/g, " ");
      let found = 0;
      for (let n = 1; n <= doc.numPages && found < MAX_HITS; n++) {
        if (cancelled()) return;
        let text = texts.get(n);
        if (text === undefined) {
          const content = await (await doc.getPage(n)).getTextContent();
          text = content.items.map((it) => ("str" in it ? it.str + (it.hasEOL ? " " : "") : "")).join(" ").replace(/\s+/g, " ");
          texts.set(n, text);
        }
        const hits = findInText(text, q, name(n), String(n), MAX_HITS - found);
        found += hits.length;
        if (hits.length) onHits(hits);
        onProgress(n / doc.numPages);
      }
    },
    go: (hit) => go(Number(hit.target)),
    clear: () => {},
  };
}

/** Page thumbnails: the server's small page pictures (#72), else drawn small by pdf.js. */
function makeThumbs(bookId: string, doc: PdfDoc, go: (page: number) => void): ThumbSource {
  const queue = serial();
  const small = (n: number) => `/api/books/${bookId}/pages/${n}.webp?w=160`;
  const served = fetch(small(1)).then((r) => r.ok, () => false);
  return {
    count: doc.numPages,
    go,
    render: async (n) => {
      if (await served) return small(n);
      return queue(async () => {
        const page = await doc.getPage(n);
        const vp = page.getViewport({ scale: 120 / page.getViewport({ scale: 1 }).width });
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(vp.width);
        canvas.height = Math.ceil(vp.height);
        await page.render({ canvas, canvasContext: canvas.getContext("2d")!, viewport: vp }).promise;
        page.cleanup();
        return canvas.toDataURL("image/jpeg", 0.7);
      });
    },
  };
}
