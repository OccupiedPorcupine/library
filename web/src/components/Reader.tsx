import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import type { FoliateView } from "foliate-js/view.js";
import { api, type BookDetail, type TocEntry } from "../lib/api";
import { DEFAULT_TYPOGRAPHY, FONT_STACK, LINE_HEIGHT, loadTypography, MARGINS, saveTypography, type TypeFlow, type TypeFont, type TypeMargin, type Typography } from "../lib/typography";
import { appIsDark, CONTENT, loadThemePref, resolveTheme, saveThemePref, THEMES, type ReaderTheme, type ResolvedTheme } from "../lib/readerTheme";
import { findInText, limitSearch, MAX_HITS, sectionsWithHits, type BookSearcher, type SearchHit } from "../lib/bookSearch";
import { deviceName } from "../lib/device";
import { type PinchHandlers, type Point, watchPinch } from "../lib/pinch";
import { wheelSwipe } from "../lib/wheelSwipe";
import { alignSnapshotText, snapshotComic, snapshotText } from "../lib/pageSnapshot";
import { canvasBlob, type Capture, getSnapshot, putSnapshot, type Snapshot } from "../lib/snapshot";
import { flush as flushOutbox, queueOp } from "../lib/outbox";
import { ConvertAction } from "./ConvertAction";
import { fromOriginal } from "../lib/convert";
import { useAnnotations, type Annotation, type AnnotationColor, type MarksBridge, type ScreenRect, type Selected } from "../lib/annotations";
import type { TextBook } from "../lib/textBook";
import { attachFoliateMarks, onPage, pageStart } from "../lib/foliateMarks";
import { drawPdfMarks, paintSearch, searchWords, textLayer, watchPdfSelection } from "../lib/pdfMarks";
import { ReaderSearch } from "./ReaderSearch";
import { ahead, loadPerfTools, perf } from "../lib/perfDebug";
import { PageLabels } from "../lib/pageLabels";
import { serial, ThumbStrip, type ThumbSource } from "./ThumbStrip";
import { BookmarkIcon, MarksPanel, NoteEditor, NotesIcon, SearchIcon, SelectionMenu, ThumbsIcon } from "./Marks";
import { REFLOW_FORMAT, ReflowToggle, useReflow } from "./ReflowToggle";
import { playOpen } from "../lib/openTransition";
import { animation, reducedMotion } from "../animations/runtime";

// PDF reflow (#16) loads only when a PDF is switched to it.
const PdfReflowView = lazy(() => import("./PdfReflowView").then((m) => ({ default: m.PdfReflowView })));

/** Formats the in-app reader can open. Anything else opens as a raw file. */
export const READABLE = new Set(["epub", "mobi", "azw3", "fb2", "cbz", "pdf", "txt", "md"]);

/** Where a contents entry points: an href inside the book, or a page number for PDFs. */
export function tocTarget(format: string, t: TocEntry): string | null {
  if (format === "pdf") return t.page ? String(t.page) : null;
  return READABLE.has(format) && t.href ? t.href : null;
}

/** "Page 3 of 8", for formats that have real pages (PDF, comics). */
interface Pages {
  page: number;
  pages: number;
}

interface Props {
  bookId: string;
  /** Href (reflowable formats) or page number (PDF) to open at; empty resumes where you left off. */
  at: string | null;
  onClose: () => void;
  onProgress: () => void;
}

const lastKey = (id: string) => `reader:last:${id}`;
const lastAtKey = (id: string) => `reader:last-at:${id}`;
const store = {
  /** When this device last saved a position for the book (ms), to compare with the server's. */
  getAt: (id: string) => {
    try {
      return Number(localStorage.getItem(lastAtKey(id))) || null;
    } catch {
      return null;
    }
  },
  get: (id: string) => {
    try {
      return localStorage.getItem(lastKey(id));
    } catch {
      return null;
    }
  },
  set: (id: string, v: string) => {
    try {
      localStorage.setItem(lastKey(id), v);
      localStorage.setItem(lastAtKey(id), String(Date.now()));
    } catch {
      /* private mode */
    }
  },
};

/** Text size for reflowable books (kept across books), or page zoom for PDFs and comics (kept per book, #43). */
const TEXT_KEY = "reader:text-size";
const zoomStoreKey = (id: string) => `reader:zoom:${id}`;
const PDF_MODE_KEY = "reader:pdf-mode";
const pageZoom = (format: string) => format === "pdf" || format === "cbz";
const zoomLimits = (format: string) =>
  format === "pdf" ? { min: 0.4, max: 4, step: 0.25 } : format === "cbz" ? { min: 1, max: 4, step: 0.25 } : { min: 0.7, max: 2, step: 0.1 };
const savedZoom = (b: { id: string; format: string }) => {
  if (!pageZoom(b.format)) return savedTextSize();
  const { min, max } = zoomLimits(b.format);
  try {
    const z = Number(localStorage.getItem(zoomStoreKey(b.id)));
    return z >= min && z <= max ? z : 1;
  } catch {
    return 1;
  }
};

/** How the reader bar's Fit menu sizes a page: the width of the reader, the whole page, or 100%. */
export type FitMode = "width" | "page" | "actual";
const FIT_LABEL: Record<FitMode, string> = { width: "Fit width", page: "Fit page", actual: "Actual size" };
const savedTextSize = () => {
  try {
    return Number(localStorage.getItem(TEXT_KEY)) || 1;
  } catch {
    return 1;
  }
};

// Whether the reader's own theme is dark. Set while a Reader is open so the highlight colours
// (drawn outside React) follow the reader's theme, not just the app's.
let activeDark: boolean | null = null;
const isDark = () => activeDark ?? appIsDark();

/**
 * A minimal reader shell (groundwork for #4): one top bar and contents list for every format.
 * EPUB, MOBI/AZW3, FB2 and CBZ render with foliate-js; PDFs with pdf.js.
 * Both engines load only when a book opens, so the shelf page stays light.
 */
export function Reader({ bookId, at, onClose: closeReader, onProgress }: Props) {
  // Closing takes the snapshot first, while the page is still on screen (an unmount would be too late).
  const onClose = useCallback(() => {
    captureRef.current();
    closeReader();
  }, [closeReader]);
  const [book, setBook] = useState<BookDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tocOpen, setTocOpen] = useState(false);
  const [where, setWhere] = useState<{ fraction: number; label?: string; page?: Pages }>({ fraction: 0 });
  // The scrubber: where the thumb is while it is being dragged (a fraction), until it is let go.
  const [scrub, setScrub] = useState<number | null>(null);
  const seekRef = useRef<(fraction: number) => void>(() => {});
  const goRef = useRef<(target: string) => void>(() => {});
  const saveTimer = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);
  // Appear from the book it was opened from (#9), before the first paint.
  useLayoutEffect(() => playOpen(rootRef.current!), []);
  const isPdf = book?.format === "pdf";
  // PDF text reflow (#16): per book; zoom and the settings shown follow the text, not the page.
  const reflow = useReflow(bookId, isPdf);

  // Highlights, notes and bookmarks (#48). The engines draw highlights and report selections
  // through `marksRef`; everything else (toolbar, note editor, list) lives here.
  // A converted book (#15) leaves out highlights and bookmarks made in its original file.
  const marks = useAnnotations(bookId, book?.convertedAt);
  const [here, setHere] = useState("");
  const [menu, setMenu] = useState<{ at: ScreenRect; sel: Selected | null; current: Annotation | null } | null>(null);
  const [noteFor, setNoteFor] = useState<{ sel: Selected | null; current: Annotation | null } | null>(null);
  const [marksOpen, setMarksOpen] = useState(false);
  const [bookmarkHere, setBookmarkHere] = useState<Annotation | null>(null);
  const clearSel = useRef<() => void>(() => {});
  const noteOpen = useRef(false);
  noteOpen.current = !!noteFor;
  const marksRef = useRef<MarksBridge>({ list: [], select: () => {}, dismiss: () => {}, pick: () => {} });
  marksRef.current = {
    list: marks.list,
    // A selection going away closes its own toolbar, never one opened for a tapped highlight.
    select: (sel) => {
      if (noteOpen.current) return;
      setMenu((m) => (sel ? { at: sel.at, sel, current: null } : m?.current ? m : null));
    },
    dismiss: () => setMenu(null),
    pick: (a, at) => !noteOpen.current && setMenu({ at, sel: null, current: a }),
  };
  // The chapter for the list, without the page number PDFs already show.
  const chapter = () => (isPdf ? where.label?.replace(/ · p\. \d+$/, "").replace(/^Page \d+ of \d+$/, "") || null : where.label ?? null);
  const highlight = (sel: Selected, color: AnnotationColor, note?: string) => {
    const { at: _at, ...rest } = sel;
    clearSel.current();
    // The same passage again (ebooks) recolours the highlight that's there instead of stacking another.
    const same = !isPdf && marks.list.find((a) => a.kind === "highlight" && a.locator === rest.locator);
    if (same) return marks.update(same.id, note ? { color, note } : { color });
    void marks.create({ ...rest, kind: "highlight", color, note: note || null, label: rest.label ?? chapter() });
  };
  const pickColor = (c: AnnotationColor) => {
    if (menu?.current) marks.update(menu.current.id, { color: c });
    else if (menu?.sel) highlight(menu.sel, c);
    setMenu(null);
  };
  const saveNote = (note: string) => {
    if (noteFor?.current) marks.update(noteFor.current.id, { note: note || null });
    else if (noteFor?.sel && note) highlight(noteFor.sel, "yellow", note);
    setNoteFor(null);
  };
  const copy = () => {
    const text = menu?.current?.text ?? menu?.sel?.text;
    if (text) void navigator.clipboard?.writeText(text).catch(() => {});
    if (menu?.sel) clearSel.current();
    setMenu(null);
  };
  const goToMark = (a: Annotation) => {
    goRef.current(a.page != null && isPdf ? String(a.page) : a.locator);
    setMarksOpen(false);
  };

  // Is the page on screen bookmarked?
  const bookmarks = marks.list.filter((a) => a.kind === "bookmark");
  useEffect(() => {
    let live = true;
    if (!here || !book) return setBookmarkHere(null);
    if (isPdf) return setBookmarkHere(bookmarks.find((b) => b.locator === `page:${here}`) ?? null);
    void (async () => {
      for (const b of bookmarks) if (await onPage(b.locator, here)) return live && setBookmarkHere(b);
      if (live) setBookmarkHere(null);
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [here, marks.list, book, isPdf]);
  const toggleBookmark = async () => {
    if (!here) return;
    if (bookmarkHere) return marks.remove(bookmarkHere.id);
    await marks.create(
      isPdf
        ? { kind: "bookmark", locator: `page:${here}`, page: Number(here), fraction: where.fraction, label: chapter() }
        : { kind: "bookmark", locator: await pageStart(here), fraction: where.fraction, label: chapter() },
    );
  };

  // Zoom: pinch (touch or trackpad) or the A-/A+ buttons. Reflowable books change text size;
  // PDFs zoom the page. While pinching, `preview` shows where it will land.
  const format = isPdf && reflow.on ? REFLOW_FORMAT : book?.format ?? "";
  const lim = zoomLimits(format);
  const [zoom, setZoomState] = useState(1);
  const [preview, setPreview] = useState<number | null>(null);
  // Buttons and keys on a PDF preview each step and commit once they pause, so a run of clicks
  // re-draws the pages once instead of at every step.
  const [stepping, setStepping] = useState(false);
  const stepTarget = useRef<number | null>(null);
  const settleTimer = useRef(0);
  const [zoomNote, setZoomNote] = useState(false);
  const [fitOpen, setFitOpen] = useState(false);
  const [typeOpen, setTypeOpen] = useState(false);
  // Search in this book (#12). Kept here so closing the panel doesn't lose the results.
  const [searchOpen, setSearchOpen] = useState(false);
  const [sq, setSq] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [sstate, setSstate] = useState<"idle" | "searching" | "done">("idle");
  const [sprog, setSprog] = useState(0);
  const [snote, setSnote] = useState<string | null>(null);
  // The book's printed page numbers (PDFs, #76): shown instead of the position in the file.
  const [labels, setLabels] = useState<PageLabels | null>(null);
  useEffect(() => {
    if (!isPdf) return;
    let live = true;
    void api
      .pageLabels(bookId)
      .then((i) => live && setLabels(i.numbered > 0 ? new PageLabels(i) : null))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [bookId, isPdf]);
  const [goto, setGoto] = useState<string | null>(null);
  const searchRef = useRef<BookSearcher | null>(null);
  // Measuring (#75, off unless switched on): scripts/perf drives the contents and search through these.
  useEffect(() => {
    if (book) void loadPerfTools().then(() => perf?.attach({ go: (t) => goRef.current(t), toc: () => book.toc.flatMap((t) => tocTarget(book.format, t) ?? []), search: searchRef }));
  }, [book]);
  // Page thumbnails strip, for PDFs and comics (#6).
  const thumbRef = useRef<ThumbSource | null>(null);
  const [stripOpen, setStripOpen] = useState(() => {
    try {
      return localStorage.getItem("reader:strip") === "1";
    } catch {
      return false;
    }
  });
  const toggleStrip = () => {
    const next = !stripOpen;
    setStripOpen(next);
    try {
      localStorage.setItem("reader:strip", next ? "1" : "0");
    } catch {
      /* private mode */
    }
  };
  const searchRun = useRef(0);
  // Right-to-left reading for comics, per book (#6).
  const [rtl, setRtl] = useState(false);
  const toggleRtl = () => {
    const next = !rtl;
    setRtl(next);
    setFitOpen(false);
    try {
      localStorage.setItem(`reader:rtl:${bookId}`, next ? "1" : "0");
    } catch {
      /* private mode */
    }
  };
  // PDFs read a page at a time (swipe like an EPUB) or as one scroll; the choice is per device (#68).
  const [pdfPaged, setPdfPaged] = useState(() => {
    try {
      return localStorage.getItem(PDF_MODE_KEY) !== "scroll";
    } catch {
      return true;
    }
  });
  const choosePdfMode = (paged: boolean) => {
    setPdfPaged(paged);
    setFitOpen(false);
    try {
      localStorage.setItem(PDF_MODE_KEY, paged ? "pages" : "scroll");
    } catch {
      /* private mode */
    }
  };
  const [themePref, setThemePref] = useState(loadThemePref);
  const [appDark, setAppDark] = useState(appIsDark);
  useEffect(() => {
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const update = () => setAppDark(appIsDark());
    mq.addEventListener("change", update);
    const mo = new MutationObserver(update);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => (mq.removeEventListener("change", update), mo.disconnect());
  }, []);
  const theme = resolveTheme(themePref, appDark);
  activeDark = CONTENT[theme].dark;
  useEffect(() => () => void (activeDark = null), []);
  const pickTheme = useCallback((t: ReaderTheme) => (setThemePref(t), saveThemePref(t)), []);
  const [typo, setTypo] = useState(loadTypography);
  const updateTypo = useCallback((patch: Partial<Typography>) => {
    setTypo((t) => {
      const next = { ...t, ...patch };
      saveTypography(next);
      return next;
    });
  }, []);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  // Where the last pinch or wheel zoom happened, for the engine to keep under the finger. Cleared by
  // the engine once used, and by anything that zooms without a point (buttons, keys, Fit).
  const originRef = useRef<Point | null>(null);
  // The engine says what zoom a Fit option means for the page on screen.
  const fitRef = useRef<(mode: FitMode) => number | null>(() => null);
  const clampZoom = useCallback(
    (z: number, exact = false) => Math.min(lim.max, Math.max(lim.min, exact ? z : Math.round(z / 0.05) * 0.05)),
    [lim.max, lim.min],
  );
  const setZoom = useCallback(
    (z: number, at?: Point, exact = false) => {
      const next = clampZoom(z, exact);
      originRef.current = at ?? null;
      clearTimeout(settleTimer.current);
      stepTarget.current = null;
      setStepping(false);
      setZoomState(next);
      setPreview(null);
      setZoomNote(true);
      setFitOpen(false);
      if (format) {
        try {
          localStorage.setItem(pageZoom(format) ? zoomStoreKey(bookId) : TEXT_KEY, String(next));
        } catch {
          /* private mode */
        }
      }
    },
    [clampZoom, format, bookId],
  );
  const stepBy = useCallback(
    (dir: 1 | -1) => {
      const step = zoomLimits(format).step;
      const base = stepTarget.current ?? zoomRef.current;
      if (format !== "pdf") return setZoom(base + dir * step);
      const next = clampZoom(base + dir * step);
      originRef.current = null;
      stepTarget.current = next;
      setStepping(true);
      setPreview(next === zoomRef.current ? null : next);
      clearTimeout(settleTimer.current);
      settleTimer.current = window.setTimeout(() => setZoom(stepTarget.current ?? zoomRef.current), 150);
    },
    [format, clampZoom, setZoom],
  );
  useEffect(() => () => clearTimeout(settleTimer.current), []);
  // A PDF switched to reflow and back trades its page zoom for the text size, and back.
  useLayoutEffect(() => void (book && setZoomState(savedZoom({ id: bookId, format }))), [format]);
  const fit =(mode: FitMode) => {
    const z = fitRef.current(mode);
    if (z) setZoom(z, undefined, true);
    setFitOpen(false);
  };
  // Cmd/Ctrl + = / - / 0 zoom instead of the browser's page zoom, which would break the layout.
  const canSearchRef = useRef(false);
  const zoomKey = useCallback(
    (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      // Cmd/Ctrl + F searches the book instead of the page around it (#12).
      if (e.key.toLowerCase() === "f" && !e.shiftKey && canSearchRef.current) {
        e.preventDefault();
        setSearchOpen(true);
        setTypeOpen(false);
        setFitOpen(false);
        return;
      }
      if (e.target instanceof HTMLElement && e.target.closest("input, textarea")) return;
      if (e.key === "=" || e.key === "+") stepBy(1);
      else if (e.key === "-" || e.key === "_") stepBy(-1);
      else if (e.key === "0") setZoom(1);
      else return;
      e.preventDefault();
    },
    [format, setZoom, stepBy],
  );
  const canSearch = !!book && READABLE.has(book.format) && book.format !== "cbz";
  canSearchRef.current = canSearch;
  const clearSearch = useCallback(() => {
    searchRun.current++;
    searchRef.current?.clear();
    setSq("");
    setHits([]);
    setSstate("idle");
  }, []);
  // Search a moment after typing stops; a newer query cancels the older one.
  useEffect(() => {
    const q = sq.trim();
    const id = ++searchRun.current;
    searchRef.current?.clear();
    setHits([]);
    setSprog(0);
    if (q.length < 2) return void setSstate("idle");
    setSstate("searching");
    const t = window.setTimeout(() => {
      const s = searchRef.current;
      if (!s) return setSstate("idle");
      s.mark?.(q);
      void s
        .run(
          q,
          (h) => id === searchRun.current && setHits((prev) => (prev.length >= MAX_HITS ? prev : [...prev, ...h].slice(0, MAX_HITS))),
          (p) => id === searchRun.current && setSprog(p),
          () => id !== searchRun.current,
        )
        .catch(() => {})
        .then((r) => {
          if (id !== searchRun.current) return;
          setSnote(r && typeof r === "object" && "note" in r ? r.note : null);
          setSstate("done");
        });
    }, 350);
    return () => clearTimeout(t);
  }, [sq]);
  const goToHit = (h: SearchHit) => {
    searchRef.current?.go(h);
    // On a phone the list would cover the page it just jumped to.
    if (matchMedia("(max-width: 640px)").matches) setSearchOpen(false);
  };
  // The Fit and Aa menus close on a press anywhere outside them and their buttons.
  useEffect(() => {
    if (!fitOpen && !typeOpen) return;
    const away = (e: PointerEvent) => {
      if (e.target instanceof Element && e.target.closest("[data-fit-menu], [data-fit-toggle], [data-type-menu], [data-type-toggle]")) return;
      setFitOpen(false);
      setTypeOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [fitOpen, typeOpen]);
  useEffect(() => {
    if (!READABLE.has(format) && format !== REFLOW_FORMAT) return;
    document.addEventListener("keydown", zoomKey);
    return () => document.removeEventListener("keydown", zoomKey);
  }, [format, zoomKey]);
  useEffect(() => {
    if (!zoomNote) return;
    const t = setTimeout(() => setZoomNote(false), 1200);
    return () => clearTimeout(t);
  }, [zoomNote, zoom]);
  const pinch = useCallback<() => PinchHandlers>(
    () => ({
      onChange: (s, at) => {
        originRef.current = at ?? null;
        setPreview(s === 1 ? null : clampZoom(zoomRef.current * s));
      },
      onEnd: (s, at) => setZoom(zoomRef.current * s, at),
    }),
    [clampZoom, setZoom],
  );
  // The whole reader (outside the book's own frames) zooms its content, never the page.
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    return watchPinch(el, pinch());
  }, [pinch]);

  // This device's last spot, unless it was saved in the original of a book now read from its converted copy (#15).
  const localSpot = (b: BookDetail | null) => {
    const spot = store.get(bookId);
    if (!spot || !b?.convertedAt) return spot;
    const savedAt = store.getAt(bookId);
    return savedAt && !fromOriginal(b.convertedAt, savedAt) ? spot : null;
  };
  // After a conversion (#15) the book opens again, now as EPUB.
  const reloadBook = () =>
    void api
      .book(bookId)
      .then((b) => (setError(null), setBook(b)))
      .catch((e: Error) => setError(e.message));

  useEffect(() => {
    api
      .book(bookId)
      .then((b) => {
        void import("../lib/deviceBooks").then((d) => d.noteDetail(b));
        setZoomState(savedZoom(b));
        try {
          setRtl(b.format === "cbz" && localStorage.getItem(`reader:rtl:${bookId}`) === "1");
        } catch {
          /* private mode */
        }
        // Another device saved a newer spot than this one's: ask before moving (and keep this open from
        // overwriting it meanwhile). A link that names its own target, or a device that has no spot yet
        // (it just opens at the server's), needs no question.
        const spot = b.locator ? (b.format === "pdf" ? b.locator.replace(/^page:/, "") : b.locator) : null;
        const local = localSpot(b);
        const serverMs = b.progressUpdatedAt ? Date.parse(b.progressUpdatedAt) : 0;
        if (!at && local && spot && spot !== local && b.progressDevice && b.progressDevice !== deviceName() && serverMs > (store.getAt(bookId) ?? 0)) {
          holdSave.current = true;
          setJump({ device: b.progressDevice, target: spot });
        }
        setBook(b);
      })
      .catch((e: Error) => setError(e.message));
  }, [bookId]);

  // Save progress a moment after the reader settles, not on every page turn, and straight away when
  // the page is hidden or closed (#7). The server keeps the exact spot, which device and when, so
  // another device can offer to pick up from it.
  const isPdfRef = useRef(false);
  isPdfRef.current = isPdf;
  const pending = useRef<{ fraction: number; locator: string; at: string } | null>(null);
  const latest = useRef<{ fraction: number; locator: string } | null>(null);
  // While the "jump to where you left off" question is open, merely opening the book must not
  // overwrite the position that is being offered.
  const holdSave = useRef(false);
  const startedAt = useRef<string | null | undefined>(undefined);
  const flush = useCallback(
    (keepalive = false) => {
      const p = pending.current;
      if (!p || holdSave.current) return;
      pending.current = null;
      clearTimeout(saveTimer.current);
      const op = { kind: "progress" as const, bookId, progress: p.fraction, locator: p.locator, device: deviceName(), at: p.at };
      // Written to this device first and sent through the outbox (#13), so a position saved offline isn't lost.
      // A closing page also sends it directly: it may not live long enough to finish the local write.
      if (keepalive) api.setProgress(bookId, p.fraction, { locator: p.locator, device: deviceName(), at: p.at }, true).catch(() => {});
      queueOp(op)
        .then(() => flushOutbox())
        .then(() => !keepalive && navigator.onLine && onProgress())
        .catch(() => {
          // Keep it for the next try, unless something newer has come in.
          pending.current ??= p;
        });
    },
    [bookId, onProgress],
  );
  const report = useCallback(
    (fraction: number, resumeAt: string, label?: string, page?: Pages) => {
      setWhere({ fraction, label, page });
      setHere(resumeAt);
      // Opening a book at the spot it was saved at isn't reading: don't bump its time.
      if (startedAt.current === undefined) startedAt.current = resumeAt;
      const moved = resumeAt !== startedAt.current;
      if (moved) startedAt.current = null;
      store.set(bookId, resumeAt);
      const locator = isPdfRef.current ? `page:${resumeAt}` : resumeAt;
      latest.current = { fraction, locator };
      if (!moved && !pending.current) return;
      pending.current = { fraction, locator, at: new Date().toISOString() };
      clearTimeout(saveTimer.current);
      saveTimer.current = window.setTimeout(() => flush(), 1500);
    },
    [bookId, flush],
  );
  useEffect(() => {
    const hide = () => document.visibilityState === "hidden" && (captureRef.current(), flush(true));
    const leave = () => (captureRef.current(), flush(true));
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", leave);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", leave);
      clearTimeout(saveTimer.current);
      captureRef.current();
      flush(true); // the reader was closed
    };
  }, [flush]);

  // Another device may be further along: offer to jump there (#7).
  const [jump, setJump] = useState<{ device: string; target: string } | null>(null);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (menu) (setMenu(null), clearSel.current());
      else if (fitOpen) setFitOpen(false);
      else if (typeOpen) setTypeOpen(false);
      else if (searchOpen) setSearchOpen(false);
      else if (marksOpen) setMarksOpen(false);
      else if (tocOpen) setTocOpen(false);
      else onClose();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [onClose, tocOpen, marksOpen, menu, fitOpen, typeOpen, searchOpen]);

  // The page behind the reader stays still, and at the top while reading (#95): iOS draws its own blur over
  // a page scrolled under the status bar, and that blur landed on the reader's toolbar. Put back on close.
  useEffect(() => {
    const root = document.documentElement;
    const overflow = root.style.overflow;
    const { scrollX, scrollY } = window;
    root.style.overflow = "hidden";
    window.scrollTo(0, 0);
    return () => {
      root.style.overflow = overflow;
      window.scrollTo(scrollX, scrollY);
    };
  }, []);

  // Where to open: a link's own target, else this device's last spot, else (a device that has never
  // opened it) the spot the server has from elsewhere.
  const serverSpot = book?.locator ? (book.format === "pdf" ? book.locator.replace(/^page:/, "") : book.locator) : null;
  const start = at ?? localSpot(book) ?? serverSpot;

  // Instant reopen (#73): the snapshot of the last page shows at once, under the chrome, and fades
  // out when the engine has drawn the real page. Only when it still matches what will be drawn.
  const snapRef = useRef<(() => Capture | null) | null>(null);
  const [snap, setSnap] = useState<{ rec: Snapshot; url: string | null; fading: boolean } | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const ready = useRef(false);
  const snapKey = (format: string) => {
    const z = savedZoomNow(format);
    if (format === "pdf") return `pdf|${theme}|z${z}|${pdfPaged ? "p" : "s"}${reflow.on ? "|reflow" : ""}`;
    if (format === "cbz") return `cbz|${theme}|z${z}|${rtlSaved() ? "r" : "l"}`;
    return `text|${theme}|s${z}|${JSON.stringify(typo)}`;
  };
  const savedZoomNow = (format: string) => (book && book.format === format ? zoom : savedZoom({ id: bookId, format }));
  const rtlSaved = () => (book ? rtl : (() => { try { return localStorage.getItem(`reader:rtl:${bookId}`) === "1"; } catch { return false; } })());
  const keyNow = useRef(snapKey);
  keyNow.current = snapKey;
  useEffect(() => {
    let live = true;
    ready.current = false;
    void getSnapshot(bookId).then((rec) => {
      // Too late to help if the page is already drawn: showing it now would only flash over it.
      if (!live || !rec || ready.current || at || store.get(bookId) !== rec.locator || rec.key !== keyNow.current(rec.format)) return;
      const url = rec.blob ? URL.createObjectURL(rec.blob) : null;
      performance.mark("snapshot-shown");
      setSnap({ rec, url, fading: false });
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId]);
  useEffect(() => () => void (snap?.url && URL.revokeObjectURL(snap.url)), [snap?.url]);
  const onReady = useCallback(() => {
    if (ready.current) return;
    ready.current = true;
    performance.mark("engine-ready");
    setSnap((s) => (s && !s.fading ? { ...s, fading: true } : s));
  }, []);
  // Gone once faded; never shown for a different theme, size or layout, a newer spot from another
  // device, or a stage of another size (the swap would jump).
  useEffect(() => {
    if (!snap?.fading) return;
    const t = setTimeout(() => setSnap(null), reducedMotion() ? 0 : 220);
    return () => clearTimeout(t);
  }, [snap?.fading]);
  useLayoutEffect(() => {
    if (!snap || snap.fading) return;
    // Before the book loads the reader's bars aren't final, so the snapshot is placed by the box it
    // was taken in, and only used when the window itself is the same size.
    const r = rootRef.current?.getBoundingClientRect();
    const stale = !r || Math.abs(r.width - snap.rec.vw) > 2 || Math.abs(r.height - snap.rec.vh) > 2 || snap.rec.key !== snapKey(snap.rec.format) || (book && book.format !== snap.rec.format) || !!jump || !!error;
    if (stale) setSnap(null);
  });
  // Take a snapshot a moment after the page settles, and as the page is hidden or the reader closes.
  const capture = useCallback(() => {
    const c = ready.current && !holdSave.current && book ? snapRef.current?.() : null;
    const locator = store.get(bookId);
    if (!c || !book || !locator) return;
    const root = rootRef.current?.getBoundingClientRect();
    const stage = stageRef.current?.getBoundingClientRect();
    if (!root || !stage) return;
    const base = { bookId, format: book.format, locator, key: snapKey(book.format), kind: c.kind, w: c.w, h: c.h, top: stage.top - root.top, vw: root.width, vh: root.height, html: c.html, savedAt: Date.now() };
    void Promise.resolve(c.blob).then((blob) => {
      if (c.kind !== "html" && !blob) return;
      void putSnapshot({ ...base, blob: blob ?? undefined });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, book]);
  const captureRef = useRef(capture);
  captureRef.current = capture;
  useEffect(() => {
    const t = setTimeout(() => captureRef.current(), 1800);
    return () => clearTimeout(t);
  }, [where.fraction, here, theme, zoom, pdfPaged, rtl, typo]);
  // "p. 3 / 8" for pages, "42%" otherwise; while dragging, where it would land.
  const shown = scrub ?? where.fraction;
  const total = where.page?.pages;
  const shownPage = total ? (scrub === null ? where.page!.page : Math.min(total, Math.max(1, Math.round(shown * (total - 1)) + 1))) : 0;
  const scrubLabel = total ? (labels ? labels.line(shownPage, total) : `p. ${shownPage} / ${total}`) : `${Math.round(shown * 100)}%`;
  const commitScrub = () => {
    if (scrub === null) return;
    seekRef.current(scrub);
    setScrub(null);
  };

  return (
    <div className="reader" ref={rootRef} data-reader-theme={theme} role="dialog" aria-modal="true" aria-label={book ? `Reading ${book.title}` : "Reader"}>
      {/* Same solid strip as the library, in the toolbar's colour, so iOS doesn't blur over the toolbar (#95). */}
      <div className="edge-top edge-top--reader" aria-hidden="true" />
      <header className="reader__bar">
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Back to book details">
          <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden>
            <path d="M15 6H1m5-5L1 6l5 5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <div className="reader__title">
          <span className="reader__book">{book?.title ?? " "}</span>
          <span className="reader__where">{where.label ?? (book?.author || " ")}</span>
        </div>
        {book && READABLE.has(book.format) && (
          <div className="reader__zoom" role="group" aria-label={pageZoom(format) ? "Zoom" : "Text size"}>
            <button
              type="button"
              className="icon-btn"
              onClick={() => stepBy(-1)}
              disabled={(preview ?? zoom) <= lim.min}
              aria-label={pageZoom(format) ? "Zoom out" : "Smaller text"}
            >
              {pageZoom(format) ? "−" : <span className="reader__a reader__a--small">A</span>}
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => stepBy(1)}
              disabled={(preview ?? zoom) >= lim.max}
              aria-label={pageZoom(format) ? "Zoom in" : "Larger text"}
            >
              {pageZoom(format) ? "+" : <span className="reader__a">A</span>}
            </button>
            {!pageZoom(format) && (
              <button type="button" className="icon-btn reader__fit-btn" data-type-toggle onClick={() => (setTypeOpen((o) => !o), setFitOpen(false))} aria-haspopup="dialog" aria-expanded={typeOpen} aria-label="Reading settings" title="Reading settings">
                Aa
              </button>
            )}
            {pageZoom(format) && (
              <button type="button" className="icon-btn reader__fit-btn" data-fit-toggle onClick={() => (setFitOpen((o) => !o), setTypeOpen(false))} aria-haspopup="menu" aria-expanded={fitOpen} aria-label="View options" title="Fit and theme (Cmd/Ctrl + 0 resets zoom)">
                View
              </button>
            )}
          </div>
        )}
        {book && READABLE.has(book.format) && (
          <>
            {canSearch && (
              <button
                type="button"
                className="icon-btn"
                data-search-toggle
                onClick={() => (setSearchOpen((o) => !o), setTypeOpen(false), setFitOpen(false), setTocOpen(false), setMarksOpen(false))}
                aria-expanded={searchOpen}
                aria-label="Search in this book"
                title="Search in this book (Cmd/Ctrl + F)"
              >
                <SearchIcon />
              </button>
            )}
            <button
              type="button"
              className={`icon-btn reader__mark${bookmarkHere ? " is-on" : ""}`}
              onClick={() => void toggleBookmark()}
              aria-pressed={!!bookmarkHere}
              aria-label={bookmarkHere ? "Remove bookmark" : "Bookmark this page"}
              title={bookmarkHere ? "Remove bookmark" : "Bookmark this page"}
            >
              <BookmarkIcon filled={!!bookmarkHere} />
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => (setMarksOpen((o) => !o), setTocOpen(false))}
              aria-expanded={marksOpen}
              aria-label="Highlights, notes and bookmarks"
              title="Highlights, notes and bookmarks"
            >
              <NotesIcon />
            </button>
          </>
        )}
        {book && book.toc.length > 0 && (
          <button type="button" className="btn reader__toc-btn" onClick={() => (setTocOpen((o) => !o), setMarksOpen(false))} aria-expanded={tocOpen}>
            Contents
          </button>
        )}
      </header>

      {fitOpen && book && pageZoom(format) && (
        <div className="reader__fit" data-fit-menu role="menu" aria-label="View options">
          {(Object.keys(FIT_LABEL) as FitMode[]).map((m) => (
            <button key={m} type="button" role="menuitem" onClick={() => fit(m)}>
              {FIT_LABEL[m]}
            </button>
          ))}
          {book.format === "pdf" &&
            ([true, false] as const).map((paged) => (
              <button key={String(paged)} type="button" role="menuitemradio" aria-checked={pdfPaged === paged} className="reader__fit-toggle" onClick={() => choosePdfMode(paged)}>
                {paged ? "Pages (swipe)" : "Scroll"}
                <span aria-hidden>{pdfPaged === paged ? "On" : ""}</span>
              </button>
            ))}
          {book.format === "cbz" && (
            <button type="button" role="menuitemcheckbox" aria-checked={rtl} className="reader__fit-toggle" onClick={toggleRtl}>
              Right-to-left (manga)
              <span aria-hidden>{rtl ? "On" : "Off"}</span>
            </button>
          )}
          {book.format === "pdf" && reflow.available && <ReflowToggle variant="menu" on={false} onChange={(on) => (reflow.set(on, here), setFitOpen(false))} />}
          <ThemeRow value={themePref} onChange={pickTheme} />
        </div>
      )}

      {searchOpen && canSearch && <ReaderSearch query={sq} onQuery={setSq} hits={hits} state={sstate} progress={sprog} note={snote} onGo={goToHit} onClear={clearSearch} />}
      {typeOpen && book && !pageZoom(format) && <TypePanel t={typo} onChange={updateTypo} theme={themePref} onTheme={pickTheme} extra={isPdf && <ReflowToggle variant="panel" on onChange={(on) => (reflow.set(on, here), setTypeOpen(false))} />} />}

      <div className="reader__stage" ref={stageRef}>
        {error && <p className="notice">Couldn’t open this book: {error}</p>}
        {error && book && <ConvertAction variant="reader" book={book} onDone={reloadBook} />}
        {book && book.format === "pdf" && !reflow.on && (
          <PdfView book={book} start={reflow.at ?? start} goRef={goRef} onReport={report} onError={setError} zoom={zoom} preview={preview} smooth={stepping} labels={labels} paged={pdfPaged} snapRef={snapRef} onReady={onReady} pinch={pinch} fitRef={fitRef} originRef={originRef} seekRef={seekRef} searchRef={searchRef} thumbRef={thumbRef} zoomKey={zoomKey} typo={typo} theme={theme} marks={marksRef} markList={marks.list} clearSel={clearSel} />
        )}
        {book && book.format === "pdf" && reflow.on && (
          <Suspense fallback={null}>
            <PdfReflowView book={book} start={reflow.at ?? start} goRef={goRef} seekRef={seekRef} searchRef={searchRef} thumbRef={thumbRef} onReport={report} onError={setError} onReady={onReady} zoom={zoom} pinch={pinch} zoomKey={zoomKey} typo={typo} theme={theme} labels={labels} css={bookCss} />
          </Suspense>
        )}
        {book && book.format !== "pdf" && READABLE.has(book.format) && (
          <FoliateViewer key={`${book.id}:${book.fileEtag}:${rtl ? "rtl" : "ltr"}`} snapRef={snapRef} onReady={onReady} rtl={rtl} book={book} start={start} goRef={goRef} onReport={report} onError={setError} zoom={zoom} preview={preview} pinch={pinch} fitRef={fitRef} originRef={originRef} seekRef={seekRef} searchRef={searchRef} thumbRef={thumbRef} zoomKey={zoomKey} typo={typo} theme={theme} marks={marksRef} markList={marks.list} clearSel={clearSel} />
        )}
        {book?.format === "cbz" && theme !== "light" && <div className="reader__dim" aria-hidden />}
        {bookmarkHere && <span className="reader__ribbon" aria-hidden />}
        {marks.error && (
          <div className="reader__toast" role="status" onClick={marks.clearError}>
            Couldn’t save that: {marks.error}
          </div>
        )}
        {(preview !== null || zoomNote) && (
          <div className="reader__zoom-note" aria-live="polite">
            {book && pageZoom(format) ? "Zoom" : "Text"} {Math.round((preview ?? zoom) * 100)}%
          </div>
        )}
        {book && !READABLE.has(book.format) && (
          <p className="notice">
            The reader doesn’t handle {book.format.toUpperCase()} yet.{" "}
            <a href={api.fileUrl(book.id)} target="_blank" rel="noreferrer">
              Open the file
            </a>
          </p>
        )}
        {book && !READABLE.has(book.format) && !error && <ConvertAction variant="reader" book={book} onDone={reloadBook} />}
      </div>

      <footer className="reader__foot">
        {book && pageZoom(book.format) && where.page && stripOpen && thumbRef.current && (
          <ThumbStrip source={thumbRef.current} current={where.page.page} rtl={rtl} kind={book.format === "pdf" ? "pdf" : "cbz"} label={labels?.active ? (n) => labels.short(n) : undefined} />
        )}
        {book && pageZoom(book.format) && where.page && (
          <button type="button" className="icon-btn reader__strip-btn" onClick={toggleStrip} aria-pressed={stripOpen} aria-label="Page thumbnails" title="Page thumbnails">
            <ThumbsIcon />
          </button>
        )}
        <input
          type="range"
          className="reader__scrub"
          min={0}
          max={1000}
          step={1}
          value={Math.round((scrub ?? where.fraction) * 1000)}
          style={{ "--p": scrub ?? where.fraction } as CSSProperties}
          disabled={!book || !READABLE.has(book.format)}
          aria-label="Reading progress"
          aria-valuetext={scrubLabel}
          onChange={(e) => setScrub(Number(e.target.value) / 1000)}
          onPointerUp={commitScrub}
          onKeyUp={commitScrub}
          onBlur={commitScrub}
        />
        {isPdf && where.page ? (
          goto !== null ? (
            <form
              className="reader__goto"
              onSubmit={(e) => {
                e.preventDefault();
                const n = labels ? labels.find(goto, where.page!.pages) : /^\d+$/.test(goto.trim()) && Number(goto) >= 1 && Number(goto) <= where.page!.pages ? Number(goto) : null;
                if (n === null) return void setGoto(goto.trim() ? `${goto} ` : null);
                goRef.current(String(n));
                setGoto(null);
              }}
            >
              <input
                autoFocus
                value={goto}
                onChange={(e) => setGoto(e.target.value)}
                onBlur={() => setGoto(null)}
                onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setGoto(null))}
                aria-label="Go to page"
                aria-invalid={goto.endsWith(" ")}
                placeholder={labels?.active ? "Printed page" : "Page"}
                inputMode="text"
              />
            </form>
          ) : (
            <button type="button" className="reader__pct reader__pct--btn" onClick={() => setGoto("")} title="Go to a page" aria-label={`${scrubLabel}. Go to a page`}>
              {scrubLabel}
            </button>
          )
        ) : (
          <span className="reader__pct">{scrubLabel}</span>
        )}
      </footer>

      {snap && <SnapshotView snap={snap} theme={theme} />}

      {jump && (
        <div className="reader__jump" role="status">
          <span>Jump to where you left off on {jump.device}?</span>
          <button
            type="button"
            className="btn"
            onClick={() => {
              holdSave.current = false;
              goRef.current(jump.target);
              setJump(null);
            }}
          >
            Jump
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              // Staying is a choice: this spot is now the latest one.
              holdSave.current = false;
              if (latest.current) pending.current = { ...latest.current, at: new Date().toISOString() };
              setJump(null);
              flush();
            }}
          >
            Stay
          </button>
        </div>
      )}

      {menu && (
        <SelectionMenu
          at={menu.at}
          current={menu.current}
          onColor={pickColor}
          onNote={() => (setNoteFor({ sel: menu.sel, current: menu.current }), setMenu(null))}
          onCopy={copy}
          onDelete={menu.current ? () => (marks.remove(menu.current!.id), setMenu(null)) : undefined}
        />
      )}
      {noteFor && (
        <NoteEditor
          quote={noteFor.current?.text ?? noteFor.sel?.text ?? null}
          color={noteFor.current?.color ?? "yellow"}
          initial={noteFor.current?.note ?? ""}
          onSave={saveNote}
          onCancel={() => setNoteFor(null)}
        />
      )}
      {book && marksOpen && (
        <MarksPanel bookId={book.id} pageLabel={labels?.active ? (p) => labels.short(p) : undefined} list={marks.list} onGo={goToMark} onEdit={(a) => (setNoteFor({ sel: null, current: a }), setMarksOpen(false))} onDelete={(a) => marks.remove(a.id)} />
      )}

      {book && tocOpen && (
        <div className="reader__toc" role="dialog" aria-label="Contents">
          <ol className="toc">
            {book.toc.map((t, i) => {
              const target = tocTarget(book.format, t);
              const minLevel = Math.min(...book.toc.map((x) => x.level));
              return (
                <li key={i} className={`toc__item${t.level === minLevel ? " is-top" : ""}`} style={{ "--lvl": Math.min(4, t.level - minLevel) } as CSSProperties}>
                  <button
                    type="button"
                    className="toc__row"
                    disabled={!target}
                    onClick={() => target && (goRef.current(target), setTocOpen(false))}
                  >
                    <span className="toc__title">{t.title}</span>
                    {t.page != null && <span className="toc__page">{labels?.short(t.page) ?? t.page}</span>}
                  </button>
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </div>
  );
}

interface EngineProps {
  book: BookDetail;
  start: string | null;
  goRef: React.MutableRefObject<(target: string) => void>;
  onReport: (fraction: number, resumeAt: string, label?: string, page?: Pages) => void;
  /** The engine fills this in: page thumbnails, for PDFs and comics (#6). */
  thumbRef: React.MutableRefObject<ThumbSource | null>;
  /** The engine fills this in: how to search this book (#12). */
  searchRef: React.MutableRefObject<BookSearcher | null>;
  /** The engine fills this in: jump to a fraction (0 to 1) of the book, for the scrubber (#4). */
  seekRef: React.MutableRefObject<(fraction: number) => void>;
  onError: (msg: string) => void;
  /** Text size (reflowable) or page zoom (PDF), 1 = default. */
  zoom: number;
  /** Where a pinch in progress would land, for a live preview. */
  preview: number | null;
  /** The preview comes from a button or key step (animate it) rather than fingers (follow them). */
  smooth?: boolean;
  /** PDFs: the printed page numbers, once known (#76). */
  labels?: PageLabels | null;
  /** PDFs: one page at a time (#68) rather than one long scroll. */
  paged?: boolean;
  /** The engine fills this in: a picture of what's on screen, for the next reopen (#73). */
  snapRef: React.MutableRefObject<(() => Capture | null) | null>;
  /** The engine calls this once the page it opened at is drawn. */
  onReady: () => void;
  /** Pinch handling for content the reader's own listeners can't see (the book's frames). */
  pinch: () => PinchHandlers;
  /** The engine fills this in: what zoom each Fit option means for the page on screen (#43). */
  fitRef: React.MutableRefObject<(mode: FitMode) => number | null>;
  /** Where the last zoom happened (client coordinates); the engine keeps that spot in place, then clears it. */
  originRef: React.MutableRefObject<Point | null>;
  /** Reading settings for reflowable books. */
  typo: Typography;
  /** Comics: read right to left (#6). Changing it re-opens the book at the same page. */
  rtl?: boolean;
  /** The theme in force (Auto already resolved against the app's). */
  theme: ResolvedTheme;
  /** Cmd/Ctrl + = - 0, for keys pressed inside the book's own frames. */
  zoomKey: (e: KeyboardEvent) => void;
  /** Highlights to draw, and where to report selections and taps on highlights (#48). */
  marks: React.MutableRefObject<MarksBridge>;
  markList: Annotation[];
  clearSel: React.MutableRefObject<() => void>;
}

/** Auto / Light / Sepia / Dark / Black, for every format. */
function ThemeRow({ value, onChange }: { value: ReaderTheme; onChange: (t: ReaderTheme) => void }) {
  return (
    <div className="reader__themes" role="group" aria-label="Theme">
      {THEMES.map((t) => (
        <button key={t.id} type="button" className="reader__theme" data-swatch={t.id} aria-pressed={value === t.id} onClick={() => onChange(t.id)}>
          <span className="reader__theme-dot" aria-hidden />
          {t.label}
        </button>
      ))}
    </div>
  );
}

/** Reading settings for reflowable books: font, line height, margins, justification, layout. */
function TypePanel({ t, onChange, theme, onTheme, extra }: { t: Typography; onChange: (patch: Partial<Typography>) => void; theme: ReaderTheme; onTheme: (t: ReaderTheme) => void; extra?: React.ReactNode }) {
  const seg = <V extends string>(label: string, value: V, options: [V, string][], set: (v: V) => void) => (
    <div className="reader__type-row" role="group" aria-label={label}>
      <span className="reader__type-label">{label}</span>
      <div className="reader__seg">
        {options.map(([v, text]) => (
          <button key={v} type="button" aria-pressed={value === v} onClick={() => set(v)}>
            {text}
          </button>
        ))}
      </div>
    </div>
  );
  return (
    <div className="reader__type" data-type-menu role="dialog" aria-label="Reading settings">
      {extra}
      <ThemeRow value={theme} onChange={onTheme} />
      {seg<TypeFont>("Font", t.font, [["book", "Book"], ["serif", "Serif"], ["sans", "Sans"]], (font) => onChange({ font }))}
      <label className="reader__type-row">
        <span className="reader__type-label">Line height</span>
        <input type="range" min={LINE_HEIGHT.min} max={LINE_HEIGHT.max} step={LINE_HEIGHT.step} value={t.lineHeight} onChange={(e) => onChange({ lineHeight: Number(e.target.value) })} />
        <span className="reader__type-value">{t.lineHeight.toFixed(1)}</span>
      </label>
      {seg<TypeMargin>("Margins", t.margin, [["narrow", "Narrow"], ["normal", "Normal"], ["wide", "Wide"]], (margin) => onChange({ margin }))}
      {seg<"on" | "off">("Justify", t.justify ? "on" : "off", [["off", "Off"], ["on", "On"]], (v) => onChange({ justify: v === "on" }))}
      {seg<TypeFlow>("Layout", t.flow, [["paginated", "Pages"], ["scrolled", "Scroll"]], (flow) => onChange({ flow }))}
      <button type="button" className="reader__type-reset" onClick={() => onChange(DEFAULT_TYPOGRAPHY)}>
        Reset to defaults
      </button>
    </div>
  );
}

// ---------- foliate-js: EPUB, MOBI/AZW3, FB2, CBZ ----------

const MIME: Record<string, string> = {
  epub: "application/epub+zip",
  cbz: "application/vnd.comicbook+zip",
  fb2: "application/x-fictionbook+xml",
  mobi: "application/x-mobipocket-ebook",
  azw3: "application/vnd.amazon.ebook",
};

/** The snapshot of the last page, laid over the stage until the engine has drawn the real one (#73). */
function SnapshotView({ snap, theme }: { snap: { rec: Snapshot; url: string | null; fading: boolean }; theme: ResolvedTheme }) {
  const { rec, url, fading } = snap;
  return (
    <div className={`snap snap--${rec.kind} snap--${rec.format}${fading ? " is-fading" : ""}`} data-snap-theme={theme} style={{ top: rec.top, left: 0, width: rec.w, height: rec.h }} aria-hidden>
      {rec.format === "cbz" && theme !== "light" && <div className="reader__dim" aria-hidden />}
      {rec.kind === "html" ? <iframe sandbox="allow-same-origin" srcDoc={rec.html} tabIndex={-1} title="" onLoad={(e) => alignSnapshotText(e.currentTarget.contentDocument)} /> : url && <img src={url} alt="" width={rec.w} height={rec.h} draggable={false} />}
    </div>
  );
}

function bookCss(theme: ResolvedTheme, size = 1, t: Typography = DEFAULT_TYPOGRAPHY) {
  const c = CONTENT[theme];
  const dark = c.dark;
  return `
    html { color-scheme: ${dark ? "dark" : "light"}; }
    html, body { background: transparent !important; color: ${c.fg} !important; }
    body { font-size: ${(1.08 * size).toFixed(3)}em; line-height: ${t.lineHeight}; }
    ${t.font === "book" ? "" : `html, body, p, li, blockquote, div, span, h1, h2, h3, h4, h5, h6 { font-family: ${FONT_STACK[t.font]} !important; }`}
    p, li, blockquote, dd { line-height: ${t.lineHeight} !important; }
    ${t.justify ? "p, li, blockquote, dd { text-align: justify !important; hyphens: auto; -webkit-hyphens: auto; }" : ""}
    a:link, a:visited { color: ${c.link} !important; }
    img, svg { ${dark ? "filter: brightness(.9);" : ""} }
    /* iOS: no system callout (Copy · Look Up · …) over the selection, so it can't collide with our toolbar (#53). */
    html, body, * { -webkit-touch-callout: none; }
    body { -webkit-user-select: text; user-select: text; }
  `;
}

function FoliateViewer({ book, start, goRef, onReport, onError, snapRef, onReady, zoom, pinch, fitRef, originRef, seekRef, searchRef, thumbRef, zoomKey, typo, theme, rtl, marks, markList, clearSel }: EngineProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  // The visible range of the last relocate: what a snapshot copies (#73).
  const lastRange = useRef<Range | null>(null);
  const viewRef = useRef<FoliateView | null>(null);
  const marksLayer = useRef<ReturnType<typeof attachFoliateMarks> | null>(null);
  useEffect(() => marksLayer.current?.sync(), [markList]);
  // Which way the last page turn went ("left"/"right" on screen) and when, so a turn that
  // crosses into another chapter can slide in from the same side.
  const cbzIndex = useRef(0);
  const turnRef = useRef<{ side: -1 | 1; at: number } | null>(null);
  const turnAnim = useRef<Animation | null>(null);
  const sectionRef = useRef<number | null>(null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const typeRef = useRef(typo);
  typeRef.current = typo;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  // Typography (#5): font, line height and justification go in the book's stylesheet; margins and
  // paginated/scrolled are renderer attributes. Re-laying out can move the page, so go back to where
  // the reader was afterwards.
  const typeApplied = useRef(typo);
  const applyTypography = (t: Typography) => {
    const view = viewRef.current;
    const r = view?.renderer;
    if (!view || !r?.setStyles) return;
    const at = view.lastLocation?.cfi;
    const m = MARGINS[t.margin];
    r.setAttribute("margin", `${m.margin}px`);
    r.setAttribute("max-inline-size", `${m.maxInline}px`);
    r.setAttribute("flow", t.flow);
    r.setStyles(bookCss(themeRef.current, zoomRef.current, t));
    // Foliate lays the new styles out a beat later; going back before that would be undone by it.
    if (at) window.setTimeout(() => void view.goTo(at), 150);
  };
  useEffect(() => {
    if (typeApplied.current === typo) return;
    typeApplied.current = typo;
    applyTypography(typo);
  }, [typo]);
  // A new theme recolours the book's text and its highlights.
  useEffect(() => {
    viewRef.current?.renderer?.setStyles?.(bookCss(theme, zoomRef.current, typeRef.current));
    marksLayer.current?.redrawAll();
  }, [theme]);
  // A new text size re-lays the book out around the current spot.
  useEffect(() => {
    viewRef.current?.renderer?.setStyles?.(bookCss(themeRef.current, zoom, typeRef.current));
  }, [zoom]);

  // Comics (fixed layout) zoom through the renderer's own `zoom` attribute. 1 means "fit the page";
  // anything else is that many times the fit-page scale, which is read back off the page frame (#43).
  const pageDocs = useRef<Document[]>([]);
  const fixedRenderer = () => {
    const r = viewRef.current?.renderer;
    return r && !r.setStyles ? r : null;
  };
  const frameScale = () => {
    for (const d of pageDocs.current) {
      const f = d.defaultView?.frameElement as HTMLElement | null | undefined;
      if (f?.isConnected && f.offsetWidth) return f.getBoundingClientRect().width / f.offsetWidth;
    }
    return null;
  };
  /** The renderer's scale in a given mode, or null before a page is up. Leaves that mode set. */
  const scaleIn = (r: NonNullable<ReturnType<typeof fixedRenderer>>, zoomAttr: string) => {
    r.setAttribute("zoom", zoomAttr);
    return frameScale();
  };
  const applyZoom = (z: number) => {
    const r = fixedRenderer();
    if (!r) return;
    const host = r as unknown as HTMLElement;
    const rect = host.getBoundingClientRect();
    const o = originRef.current;
    originRef.current = null;
    const x = o ? o.x - rect.left : host.clientWidth / 2;
    const y = o ? o.y - rect.top : host.clientHeight / 2;
    const fx = (host.scrollLeft + x) / (host.scrollWidth || 1);
    const fy = (host.scrollTop + y) / (host.scrollHeight || 1);
    const base = scaleIn(r, "fit-page");
    if (z !== 1 && base) r.setAttribute("zoom", String(base * z));
    // Zoomed pages can be wider than the screen: let them scroll to their left edge too, not centre-clip.
    host.style.justifyContent = z > 1 ? "safe center" : "";
    if (z > 1) {
      host.scrollLeft = fx * host.scrollWidth - x;
      host.scrollTop = fy * host.scrollHeight - y;
    }
  };
  const applyZoomRef = useRef(applyZoom);
  applyZoomRef.current = applyZoom;
  useEffect(() => applyZoomRef.current(zoom), [zoom]);
  fitRef.current = (mode) => {
    const r = fixedRenderer();
    if (!r) return null;
    const page = scaleIn(r, "fit-page");
    const target = mode === "width" ? scaleIn(r, "fit-width") : mode === "actual" ? 1 : page;
    r.setAttribute("zoom", zoom === 1 || !page ? "fit-page" : String(page * zoom));
    return page && target ? target / page : null;
  };

  const turn = useCallback((side: -1 | 1) => {
    const view = viewRef.current;
    if (!view) return;
    turnRef.current = { side, at: performance.now() };
    view.renderer.toggleAttribute("animated", animation("turn").slide);
    void (side < 0 ? view.goLeft() : view.goRight());
  }, []);

  useEffect(() => {
    let cancelled = false;
    let remoteBook: { prefetch?: (index: number) => void } | null = null;
    const host = hostRef.current!;
    const pageKeys = (e: KeyboardEvent) => (zoomKey(e), keyTurn(e));
    // Two-finger sideways swipe: one page per gesture, then wait for the gesture to finish.
    const swipe = wheelSwipe(turn);
    host.addEventListener("wheel", swipe, { passive: false });
    (async () => {
      await loadPerfTools();
      perf?.book(book.id, book.format, start ?? "");
      const foliate = await import("foliate-js/view.js");
      // EPUB and CBZ load chapter by chapter, page by page (#71); null means "download the whole file".
      // A copy kept on this device (#13) opens first; otherwise the chapter-by-chapter route below.
      const kept = await (await import("../lib/deviceBooks")).deviceFileFor(book);
      const remote = !kept && (book.format === "epub" || book.format === "cbz") ? await (await import("../lib/remoteBook")).openRemoteBook(book) : null;
      remoteBook = remote;
      let file: File | TextBook | object;
      if (remote) file = remote;
      else {
        let blob: Blob;
        if (kept) blob = kept;
        else {
          const res = await fetch(api.fileUrl(book.id));
          if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
          blob = await res.blob();
        }
        // TXT and Markdown are turned into a book foliate can open (#5); the rest it reads itself.
        // foliate-js tells formats apart by file name and type, so give it both.
        file =
          book.format === "txt" || book.format === "md"
            ? await (await import("../lib/textBook")).makeTextBook(await blob.text(), book.format, book.title)
            : new File([blob], book.fileName, { type: MIME[book.format] ?? "" });
      }
      if (cancelled) return;
      const view = document.createElement("foliate-view") as FoliateView;
      view.className = "reader__foliate";
      host.append(view);
      viewRef.current = view;
      perf?.foliate(view);
      marksLayer.current = attachFoliateMarks(view, () => marks.current, isDark);
      clearSel.current = () => marksLayer.current?.clearSelection();
      // The comic page(s) on screen as pixels (at 100% zoom, where they open), or the visible text as markup.
      snapRef.current = () => {
        if (book.format === "cbz") return zoomRef.current === 1 ? snapshotComic(pageDocs.current, hostRef.current) : null;
        return typeRef.current.flow === "scrolled" ? null : snapshotText(lastRange.current, hostRef.current);
      };
      view.addEventListener("relocate", (e) => {
        lastRange.current = (e as CustomEvent<{ range?: Range }>).detail.range ?? null;
        const loc = (e as CustomEvent<{ fraction: number; cfi: string; tocItem?: { label: string }; section?: { current: number; total: number } }>).detail;
        cbzIndex.current = loc.section?.current ?? 0;
        remoteBook?.prefetch?.(cbzIndex.current);
        // Comics are ready when their picture is drawn (below), not when the page is located.
        if (book.format !== "cbz") onReady();
        onReport(loc.fraction ?? 0, loc.cfi, loc.tocItem?.label?.trim(), book.format === "cbz" && loc.section ? { page: loc.section.current + 1, pages: loc.section.total } : undefined);
        // The page-turn module (#18) animates the new page. The default lets pages within a chapter
        // slide in the renderer itself, and slides a new chapter (a fresh page) in from the side the
        // reader turned towards. A turn into a new chapter can land twice: the second one replays.
        const section = loc.section?.current ?? null;
        const t = turnRef.current;
        const changed = section !== sectionRef.current && sectionRef.current !== null;
        const anim = animation("turn");
        if (t && performance.now() - t.at < 1500 && (changed || !anim.slide)) {
          turnAnim.current?.cancel();
          turnAnim.current = anim.play?.(view.renderer, { side: t.side, chapter: changed }) ?? null;
        }
        // A turn can report several locations; only the chapter change uses it up.
        if (changed) turnRef.current = null;
        sectionRef.current = section;
      });
      // Keys and sideways trackpad swipes inside the page itself (it's an iframe, so these
      // don't reach the document's own listeners).
      view.addEventListener("load", (e) => {
        const doc = (e as CustomEvent<{ doc: Document }>).detail.doc;
        if (book.format === "cbz") {
          const img = doc.querySelector("img");
          const drawn = () => requestAnimationFrame(() => requestAnimationFrame(onReady));
          if (img?.complete && img.naturalWidth) drawn();
          else img?.addEventListener("load", drawn, { once: true });
        }
        doc.addEventListener("keydown", pageKeys);
        doc.addEventListener("wheel", swipe, { passive: false });
        // Pinch points are relative to the page frame; the reader wants them on screen.
        const frame = doc.defaultView?.frameElement as HTMLElement | null | undefined;
        const onScreen = (at?: Point) => {
          if (!at || !frame) return at;
          const r = frame.getBoundingClientRect();
          const k = r.width / (frame.offsetWidth || 1);
          return { x: r.left + at.x * k, y: r.top + at.y * k };
        };
        const h = pinch();
        watchPinch(doc, { onChange: (s, at) => h.onChange(s, onScreen(at)), onEnd: (s, at) => h.onEnd(s, onScreen(at)) });
        pageDocs.current = [...pageDocs.current.filter((d) => d.defaultView?.frameElement?.isConnected), doc];
      });
      // Manga reads right to left: the book says so before it opens, which orders spreads and turns pages (#6).
      if (rtl && book.format === "cbz") {
        const comic = (remote ?? (await foliate.makeBook(file as File))) as { dir?: string };
        comic.dir = "rtl";
        await view.open(comic);
      } else await view.open(file);
      // Slide between pages, following a finger on touch screens (foliate's "animated" mode), unless
      // the page-turn module (#18) animates pages itself or motion is off.
      if (animation("turn").slide) view.renderer.setAttribute("animated", "");
      view.renderer.setAttribute("max-inline-size", `${MARGINS[typeRef.current.margin].maxInline}px`);
      view.renderer.setAttribute("margin", `${MARGINS[typeRef.current.margin].margin}px`);
      view.renderer.setAttribute("gap", "6%");
      if (typeRef.current.flow === "scrolled" && view.renderer.setStyles) view.renderer.setAttribute("flow", "scrolled");
      // Fixed-layout (pre-paginated) books get a renderer without setStyles.
      view.renderer.setStyles?.(bookCss(themeRef.current, zoomRef.current, typeRef.current));
      goRef.current = (target) => void view.goTo(target);
      seekRef.current = (f) => void view.goToFraction(f);
      searchRef.current = {
        async run(query, onHits, onProgress, cancelled) {
          // EPUBs indexed on the server (#71): ask which chapters have the words, then let foliate search just
          // those, so a hit in chapter 199 costs one chapter's download, not 199. A copy kept on this device
          // (#13) has every chapter at hand, and may be read offline: it searches them all here as before.
          const only = book.format === "epub" && !kept && view.book.sections ? await sectionsWithHits(book.id, query) : null;
          if (cancelled()) return;
          if (only === "none") return { note: "This book has no searchable text." };
          if (only?.size === 0) return onProgress(1);
          const unlimit = only ? limitSearch(view.book.sections!, only) : null;
          try {
            let found = 0;
            for await (const r of view.search({ query })) {
              if (cancelled()) return view.clearSearch();
              if (r === "done") break;
              if ("progress" in r) onProgress(r.progress);
              else {
                onHits(r.subitems.map((s) => ({ id: s.cfi, label: r.label?.trim() || "", pre: s.excerpt.pre, match: s.excerpt.match, post: s.excerpt.post, target: s.cfi })));
                found += r.subitems.length;
                if (found >= MAX_HITS) break;
              }
            }
            if (only) onProgress(1);
          } finally {
            unlimit?.();
          }
        },
        go: (hit) => void view.goTo(hit.target),
        clear: () => view.clearSearch(),
      };
      // Comic page thumbnails (#6): the page's image is shrunk without decoding it at full size,
      // and the page is let go again unless it is one the reader is on or next to.
      const sections = view.book.sections;
      if (book.format === "cbz" && sections) {
        const queue = serial();
        thumbRef.current = {
          count: sections.length,
          go: (n) => void view.goTo(n - 1),
          render: (n) => {
            // Served on demand (#71): the server sends a small WebP of the page (#72) instead of the full image.
            if (remote) return Promise.resolve(`/api/books/${book.id}/entry/${(sections[n - 1] as unknown as { id: string }).id.split("/").map(encodeURIComponent).join("/")}?w=160`);
            return queue(async () => {
              const section = sections[n - 1]!;
              const html = await (await fetch(await section.load())).text();
              const img = /src="([^"]+)"/.exec(html)?.[1];
              if (!img) return null;
              const bitmap = await createImageBitmap(await (await fetch(img)).blob(), { resizeWidth: 120, resizeQuality: "medium" });
              const canvas = document.createElement("canvas");
              canvas.width = bitmap.width;
              canvas.height = bitmap.height;
              canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
              bitmap.close();
              if (Math.abs(n - 1 - cbzIndex.current) > 2) section.unload?.();
              return canvas.toDataURL("image/jpeg", 0.7);
            });
          },
        };
      }
      // A saved spot can stop fitting (e.g. a book repacked from comic to EPUB): start over then.
      if (start) await view.init({ lastLocation: start }).catch(() => view.init({ showTextStart: true }));
      else await view.init({ showTextStart: true });
      // Comics open at the zoom remembered for this book.
      if (zoomRef.current !== 1) applyZoomRef.current(zoomRef.current);
    })().catch((e: Error) => !cancelled && onError(e.message));

    return () => {
      cancelled = true;
      host.removeEventListener("wheel", swipe);
      viewRef.current?.close();
      viewRef.current?.remove();
      viewRef.current = null;
      marksLayer.current = null;
      snapRef.current = null;
    };
    // Open once per book; later jumps go through goRef.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id]);

  const keyTurn = (e: KeyboardEvent) => {
    if (e.target instanceof HTMLElement && e.target.closest("input, textarea, .reader__toc")) return;
    if (e.key === "ArrowLeft" || e.key === "PageUp") (e.preventDefault(), turn(-1));
    if (e.key === "ArrowRight" || e.key === "PageDown" || e.key === " ") (e.preventDefault(), turn(1));
  };
  useEffect(() => {
    document.addEventListener("keydown", keyTurn);
    return () => document.removeEventListener("keydown", keyTurn);
  });

  return (
    <div className="reader__paged">
      <button type="button" className="reader__turn reader__turn--prev" aria-label="Previous page" onClick={() => turn(-1)} />
      <div className="reader__host" ref={hostRef} />
      <button type="button" className="reader__turn reader__turn--next" aria-label="Next page" onClick={() => turn(1)} />
    </div>
  );
}

// ---------- pdf.js ----------

type PdfDoc = import("pdfjs-dist").PDFDocumentProxy;

/** Canvases past this many pixels fail on iOS Safari, so a very zoomed page is drawn a little softer instead. */
const MAX_CANVAS_PIXELS = 16_000_000;

// Page previews come from the server (#72). If the first few all fail (the server has no pdftoppm),
// stop asking for them for the rest of the session.
let previewErrors = 0;
const previewsOff = () => previewErrors >= 3;
const previewFailed = () => void previewErrors++;
const previewWorked = () => void (previewErrors = 0);

function PdfView({ book, start, goRef, onReport, onError, zoom, preview, smooth, labels, paged = false, snapRef, onReady, fitRef, originRef, seekRef, searchRef, thumbRef, theme, marks, markList, clearSel }: EngineProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const [pageW, setPageW] = useState(612);
  const [doc, setDoc] = useState<PdfDoc | null>(null);
  const [ratio, setRatio] = useState(1.414);
  const rendered = useRef(new Map<number, { cancel(): void }>());
  // The page to keep in view while page sizes settle (first load, window resizes).
  const anchor = useRef(Math.max(1, Number(start) || 1));
  // Paged reading (#68): the page on screen, and a hook for the renderer to follow it.
  const [cur, setCur] = useState(anchor.current);
  const curRef = useRef(cur);
  const pagedRef = useRef(paged);
  pagedRef.current = paged;
  const pagedSync = useRef<(() => void) | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const labelsRef = useRef(labels);
  labelsRef.current = labels;
  // The search words painted on the pages (#70); repainted as pages are drawn.
  const searchWordsRef = useRef<string[]>([]);
  const paintRef = useRef(() => {});
  paintRef.current = () => scrollRef.current && paintSearch(scrollRef.current, searchWordsRef.current);
  useEffect(() => () => paintSearch(document.body, []), []);
  const readyCb = useRef(onReady);
  readyCb.current = onReady;
  const dirRef = useRef<1 | -1>(1);

  useEffect(() => {
    let cancelled = false;
    let loaded: PdfDoc | null = null;
    (async () => {
      await loadPerfTools();
      perf?.book(book.id, "pdf", String(anchor.current));
      const pdfjs = await import("pdfjs-dist");
      const worker = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
      pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
      // Range requests: big PDFs show their first pages before the whole file arrives.
      loaded = await pdfjs.getDocument(await (await import("../lib/pdfLoad")).pdfSource(book.id, book.fileEtag)).promise;
      if (cancelled) return void loaded.loadingTask.destroy();
      const first = await loaded.getPage(1);
      const vp = first.getViewport({ scale: 1 });
      setRatio(vp.height / vp.width);
      setPageW(vp.width);
      setDoc(loaded);
    })().catch((e: Error) => !cancelled && onError(e.message));
    return () => {
      cancelled = true;
      void loaded?.loadingTask.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id]);

  // Fit pages to the width of the reader, up to a comfortable maximum.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Paged: the whole page fits the screen at 100%. Scrolling: the page is as wide as the reader.
    const size = () => setFit(paged ? Math.max(120, Math.min(el.clientWidth - 32, (el.clientHeight - 72) / ratio)) : Math.min(900, el.clientWidth - 32));
    const ro = new ResizeObserver(size);
    ro.observe(el);
    size();
    return () => ro.disconnect();
  }, [paged, ratio]);
  const [fit, setFit] = useState(800);
  // Derived in the same render as the zoom, so the new width, the restored scroll and the removed
  // preview transform all land in one frame (an effect here left a frame at the old size).
  const width = Math.round(fit * zoom);

  // Fit options: the zoom at which a page is as wide as the reader, wholly in view, or 100% (96 dpi).
  fitRef.current = (mode) => {
    const el = scrollRef.current;
    if (!el || !fit) return null;
    const availW = el.clientWidth - 32;
    const availH = el.clientHeight - 72;
    const w = mode === "width" ? availW : mode === "page" ? Math.min(availW, availH / ratio) : (pageW * 96) / 72;
    return w > 0 ? w / fit : null;
  };

  // Zooming keeps the spot under the pinch / pointer (or the middle of the screen) where it was, so
  // the reader doesn't lose their place. Positions are tracked as a fraction of the page column, so
  // it holds whatever the new width is, and for window resizes too.
  const spot = useRef<{ left: number; top: number; w: number; h: number; sl: number; st: number } | null>(null);
  const snapshot = useCallback(() => {
    const el = scrollRef.current;
    const pages = pagesRef.current;
    if (!el || !pages) return;
    spot.current = { left: pages.offsetLeft, top: pages.offsetTop, w: pages.offsetWidth, h: pages.offsetHeight, sl: el.scrollLeft, st: el.scrollTop };
  }, []);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const pages = pagesRef.current;
    const prev = spot.current;
    if (!el || !pages || !doc) return;
    if (prev && prev.w > 0 && prev.h > 0) {
      const rect = el.getBoundingClientRect();
      const o = originRef.current;
      const x = o ? o.x - rect.left : el.clientWidth / 2;
      const y = o ? o.y - rect.top : el.clientHeight / 2;
      const fx = Math.min(1, Math.max(0, (prev.sl + x - prev.left) / prev.w));
      const fy = Math.min(1, Math.max(0, (prev.st + y - prev.top) / prev.h));
      el.scrollLeft = pages.offsetLeft + fx * pages.offsetWidth - x;
      el.scrollTop = pages.offsetTop + fy * pages.offsetHeight - y;
    }
    originRef.current = null;
    snapshot();
  }, [width, doc, originRef, snapshot]);

  const report = useCallback(
    (page: number) => {
      if (!doc) return;
      const label = [...book.toc].reverse().find((t) => t.page != null && t.page <= page)?.title;
      // The printed number leads; the file position follows only when it differs (#76).
      const shown = labels?.of(page);
      const where = shown && shown !== String(page) ? `p. ${shown} (${page} of ${doc.numPages})` : `Page ${page} of ${doc.numPages}`;
      onReport(doc.numPages > 1 ? (page - 1) / (doc.numPages - 1) : 1, String(page), label ? `${label} · p. ${shown || page}` : where, { page, pages: doc.numPages });
    },
    [doc, book.toc, onReport, labels],
  );

  // Show page p (paged mode). `dir` is which way the reader is going, for where the next page starts.
  const showPage = useCallback(
    (p: number) => {
      if (!doc) return;
      const n = Math.min(doc.numPages, Math.max(1, p));
      if (n === curRef.current) return;
      perf?.nav(String(n), String(curRef.current));
      dirRef.current = n > curRef.current ? 1 : -1;
      curRef.current = n;
      anchor.current = n;
      setCur(n);
      report(n);
      if (ahead && doc) ahead.pdfMoved(doc, n);
    },
    [doc, report],
  );

  const goToPage = useCallback(
    (p: number, smooth = true) => {
      if (pagedRef.current) return showPage(p);
      perf?.nav(String(p));
      const el = scrollRef.current?.querySelector<HTMLElement>(`[data-page="${p}"]`);
      el?.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
    },
    [showPage],
  );

  useEffect(() => {
    goRef.current = (t) => ((anchor.current = Number(t)), goToPage(Number(t)));
    seekRef.current = (f) => {
      const pages = doc?.numPages ?? 1;
      goRef.current(String(Math.min(pages, Math.max(1, Math.round(f * (pages - 1)) + 1))));
    };
  }, [goRef, seekRef, goToPage, doc]);

  // For the next reopen (#73): the stage as the reader will lay it out on open, with the page being
  // read first (at the top, centred or left-aligned like the real layout) and, scrolling, those below it.
  useEffect(() => {
    if (!doc) return;
    snapRef.current = () => {
      const sc = scrollRef.current;
      if (!sc || !sc.clientWidth || !sc.clientHeight) return null;
      const w = sc.clientWidth;
      const h = sc.clientHeight;
      const dpr = Math.min(2, devicePixelRatio || 1);
      const out = document.createElement("canvas");
      out.width = Math.round(w * dpr);
      out.height = Math.round(h * dpr);
      const ctx = out.getContext("2d")!;
      const first = pagedRef.current ? curRef.current : anchor.current;
      // Scrolling opens with the page's top at the top edge (page 1 keeps the padding above it).
      let y = !pagedRef.current && first > 1 ? 0 : 24;
      let drew = false;
      for (let n = first; n <= doc.numPages && y < h; n++) {
        const slot = sc.querySelector<HTMLElement>(`[data-page="${n}"]`);
        const c = slot?.querySelector("canvas");
        if (!slot || !c || slot.classList.contains("is-stale")) {
          if (n === first) return null;
          break;
        }
        const x = slot.offsetWidth <= w - 32 ? 16 + (w - 32 - slot.offsetWidth) / 2 : 16;
        ctx.drawImage(c, x * dpr, y * dpr, slot.offsetWidth * dpr, slot.offsetHeight * dpr);
        drew = true;
        if (pagedRef.current) break;
        y += slot.offsetHeight + 18;
      }
      return drew ? { kind: "image", w, h, blob: canvasBlob(out) } : null;
    };
    return () => {
      snapRef.current = null;
    };
  }, [doc, snapRef]);

  // Page thumbnails (#6): small renders, one at a time, only of pages the strip asks for.
  useEffect(() => {
    if (!doc) return;
    const queue = serial();
    // The server's 160 px pictures (#72): no pdf.js work and no range requests for the strip. Without
    // them (pdftoppm missing on the server) the pages are drawn small by pdf.js as before.
    const small = (n: number) => `/api/books/${book.id}/pages/${n}.webp?w=160`;
    const served = fetch(small(1)).then((r) => r.ok, () => false);
    thumbRef.current = {
      count: doc.numPages,
      go: (n) => goRef.current(String(n)),
      render: async (n) => {
        if (await served) return small(n);
        return drawn(n);
      },
    };
    const drawn = (n: number) =>
        queue(async () => {
          const page = await doc.getPage(n);
          const scale = 120 / page.getViewport({ scale: 1 }).width;
          const vp = page.getViewport({ scale });
          const canvas = document.createElement("canvas");
          canvas.width = Math.ceil(vp.width);
          canvas.height = Math.ceil(vp.height);
          await page.render({ canvas, canvasContext: canvas.getContext("2d")!, viewport: vp }).promise;
          page.cleanup();
          return canvas.toDataURL("image/jpeg", 0.7);
        });
    return () => {
      thumbRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, goRef, thumbRef]);

  // Search the text of every page (#12), page by page so the first matches show quickly.
  const pageText = useRef(new Map<number, string>());
  useEffect(() => {
    pageText.current.clear();
    if (!doc) return;
    searchRef.current = {
      async run(query, onHits, onProgress, cancelled) {
        // The server has each page's text indexed: one small request instead of reading every page.
        try {
          const r = await api.bookSearch(book.id, query);
          if (cancelled()) return;
          if (r.state === "none") return { note: "This PDF has no searchable text." };
          if (r.state === "ready") {
            onHits([...r.hits].sort((a, b) => a.page - b.page).map((h) => ({ id: `p${h.page}`, label: `Page ${labelsRef.current?.short(h.page) ?? h.page}`, pre: h.pre, match: h.match, post: h.post, target: String(h.page) })));
            onProgress(1);
            return;
          }
        } catch {
          /* offline, or a server without it: search here instead */
        }
        const q = query.replace(/\s+/g, " ");
        let found = 0;
        for (let n = 1; n <= doc.numPages; n++) {
          if (cancelled()) return;
          let text = pageText.current.get(n);
          if (text === undefined) {
            const content = await (await doc.getPage(n)).getTextContent();
            text = content.items.map((it) => ("str" in it ? it.str + (it.hasEOL ? " " : "") : "")).join(" ").replace(/\s+/g, " ");
            pageText.current.set(n, text);
          }
          const hits = findInText(text, q, `Page ${labelsRef.current?.short(n) ?? n}`, String(n), MAX_HITS - found);
          found += hits.length;
          if (hits.length) onHits(hits);
          onProgress(n / doc.numPages);
          if (found >= MAX_HITS) return;
        }
      },
      go: (hit) => goRef.current(hit.target),
      clear: () => {
        searchWordsRef.current = [];
        paintRef.current();
      },
      mark: (q) => {
        searchWordsRef.current = q ? searchWords(q) : [];
        paintRef.current();
      },
    };
    return () => {
      searchRef.current = null;
    };
  }, [doc, searchRef, goRef]);

  // Open on the saved page. Later size changes keep their place through the spot tracking above.
  useLayoutEffect(() => {
    if (doc && anchor.current > 1) goToPage(Math.min(anchor.current, doc.numPages), false);
    snapshot();
  }, [doc, goToPage, snapshot]);

  // Switching between pages and scroll keeps the page being read.
  const wasPaged = useRef(paged);
  useLayoutEffect(() => {
    if (wasPaged.current === paged) return;
    wasPaged.current = paged;
    if (!doc) return;
    const p = Math.min(doc.numPages, Math.max(1, anchor.current));
    curRef.current = p;
    setCur(p);
    if (!paged) scrollRef.current?.querySelector<HTMLElement>(`[data-page="${p}"]`)?.scrollIntoView({ block: "start" });
    snapshot();
  }, [paged, doc, snapshot]);

  // A new page starts at its top (its left edge going forward, its right edge going back).
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!paged || !el) return;
    el.scrollTop = 0;
    el.scrollLeft = dirRef.current > 0 ? 0 : el.scrollWidth;
    snapshot();
    pagedSync.current?.();
  }, [cur, paged, snapshot]);

  // Render pages near the viewport, the one in view first; drop canvases far away to keep memory
  // flat on long PDFs. After a zoom the old canvas stays, stretched, until the sharp one is ready, so
  // a page is never blank; its stale text layer is hidden meanwhile (`is-stale`).
  useEffect(() => {
    const root = scrollRef.current;
    if (!doc || !root) return;
    const map = rendered.current;
    let dead = false; // this run's width is out of date once true
    const want = new Set<HTMLElement>();
    let running = 0;
    const slots = root.querySelectorAll<HTMLElement>("[data-page]");
    slots.forEach((el) => el.classList.add("is-stale"));

    // The server's picture of the page (#72) sits in the slot until pdf.js has drawn the page: same
    // size as the slot, and replaced by the canvas in the same step, so nothing moves.
    const showPreview = (slot: HTMLElement) => {
      if (slot.firstChild || previewsOff()) return;
      // Pages on screen get theirs at once. The ones just outside wait a moment and ask at low priority,
      // so they don't share the connection with the page being read.
      const r = slot.getBoundingClientRect();
      const box = root.getBoundingClientRect();
      const onScreen = r.bottom > box.top && r.top < box.bottom && r.right > box.left && r.left < box.right;
      if (!onScreen) {
        setTimeout(() => !dead && (want.has(slot) || map.has(Number(slot.dataset.page))) && addPreview(slot, false), 400);
        return;
      }
      addPreview(slot, true);
    };
    const addPreview = (slot: HTMLElement, high: boolean) => {
      if (slot.firstChild || previewsOff()) return;
      const img = new Image();
      img.fetchPriority = high ? "high" : "low";
      img.className = "pdf-page__preview";
      img.alt = "";
      img.draggable = false;
      img.decoding = "async";
      img.onerror = () => (img.remove(), previewFailed());
      img.onload = () => (previewWorked(), perf?.shown(slot.dataset.page!, "preview"));
      img.src = `/api/books/${book.id}/pages/${slot.dataset.page}.webp?w=1200`;
      slot.append(img);
    };

    const draw = (slot: HTMLElement) => {
      const n = Number(slot.dataset.page);
      let task: { cancel(): void } | null = null;
      let text: { cancel(): void } | null = null;
      const entry = { cancel: () => (task?.cancel(), text?.cancel()) };
      map.set(n, entry);
      running++;
      const worked = perf?.working(String(n));
      const finish = () => {
        worked?.();
        running--;
        pump();
      };
      void doc
        .getPage(n)
        .then(async (page) => {
          if (dead || map.get(n) !== entry) return;
          const dpr = Math.min(2, devicePixelRatio || 1);
          const base = width / page.getViewport({ scale: 1 }).width;
          let vp = page.getViewport({ scale: base * dpr });
          // Re-drawn at the new zoom (not a stretched bitmap), within what a canvas can hold.
          if (vp.width * vp.height > MAX_CANVAS_PIXELS) vp = page.getViewport({ scale: base * dpr * Math.sqrt(MAX_CANVAS_PIXELS / (vp.width * vp.height)) });
          const canvas = document.createElement("canvas");
          canvas.width = Math.floor(vp.width);
          canvas.height = Math.floor(vp.height);
          const t = page.render({ canvas, canvasContext: canvas.getContext("2d")!, viewport: vp });
          task = t;
          await t.promise;
          if (dead || map.get(n) !== entry) return;
          // Text first, then swap canvas, highlights and text in together: no frame without a page.
          const layer = await textLayer(page, width / page.getViewport({ scale: 1 }).width);
          text = layer;
          const div = await layer.done;
          if (dead || map.get(n) !== entry) return layer.cancel();
          slot.style.aspectRatio = `${vp.width} / ${vp.height}`;
          slot.replaceChildren(canvas);
          drawPdfMarks(slot, marks.current.list, isDark());
          slot.append(div);
          slot.classList.remove("is-stale");
          paintRef.current();
          perf?.shown(String(n), "page");
          if (n === (pagedRef.current ? curRef.current : anchor.current)) readyCb.current();
        })
        .catch(() => {})
        .finally(finish);
    };
    // At most two at a time, nearest to the middle of the screen first.
    const pump = () => {
      while (!dead && running < 2 && want.size) {
        const mid = root.scrollTop + root.clientHeight / 2;
        let best: HTMLElement | null = null;
        let bestD = Infinity;
        for (const el of want) {
          // Paged: this page, then the next, then the previous. Scrolling: nearest the middle.
          const n = Number(el.dataset.page);
          const d = pagedRef.current ? Math.abs(n - curRef.current) * 2 + (n < curRef.current ? 1 : 0) : Math.abs(el.offsetTop + el.offsetHeight / 2 - mid);
          if (d < bestD) (best = el), (bestD = d);
        }
        if (!best) return;
        want.delete(best);
        if (!map.has(Number(best.dataset.page))) draw(best);
      }
    };
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const slot = e.target as HTMLElement;
          const n = Number(slot.dataset.page);
          if (e.isIntersecting) {
            if (!map.has(n)) (want.add(slot), showPreview(slot));
          } else {
            want.delete(slot);
            if (map.has(n)) {
              map.get(n)!.cancel();
              map.delete(n);
              slot.replaceChildren();
              slot.classList.remove("is-stale");
            }
          }
        }
        pump();
      },
      { root, rootMargin: "150% 0px" },
    );
    // Paged: no observer; the page on screen and its neighbours are drawn, the rest are dropped.
    const sync = () => {
      const c = curRef.current;
      slots.forEach((slot) => {
        const n = Number(slot.dataset.page);
        if (Math.abs(n - c) <= 1) {
          if (!map.has(n)) (want.add(slot), showPreview(slot));
        } else {
          want.delete(slot);
          if (map.has(n)) {
            map.get(n)!.cancel();
            map.delete(n);
            slot.replaceChildren();
            slot.classList.remove("is-stale");
          }
        }
      });
      pump();
    };
    if (paged) {
      pagedSync.current = sync;
      sync();
    } else slots.forEach((el) => io.observe(el));
    return () => {
      dead = true;
      pagedSync.current = null;
      io.disconnect();
      map.forEach((t) => t.cancel());
      map.clear();
    };
  }, [doc, width, paged]);

  // Highlights: redraw when they change; report selections on the pages.
  useEffect(() => {
    scrollRef.current?.querySelectorAll<HTMLElement>(".pdf-page[data-page]").forEach((slot) => {
      if (slot.firstChild) drawPdfMarks(slot, markList, isDark());
    });
  }, [markList, theme]);
  useEffect(() => {
    const root = scrollRef.current;
    if (!doc || !root) return;
    clearSel.current = () => document.getSelection()?.removeAllRanges();
    return watchPdfSelection(root, () => marks.current, () => doc.numPages);
  }, [doc, marks, clearSel]);

  // Current page from scroll position (scrolling mode); paged mode just tracks where it is.
  useEffect(() => {
    const root = scrollRef.current;
    if (!doc || !root) return;
    if (paged) {
      report(curRef.current);
      root.addEventListener("scroll", snapshot, { passive: true });
      return () => root.removeEventListener("scroll", snapshot);
    }
    let raf = 0;
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const mid = root.scrollTop + root.clientHeight / 3;
        const slots = root.querySelectorAll<HTMLElement>("[data-page]");
        let page = 1;
        for (const s of slots) {
          if (s.offsetTop > mid) break;
          page = Number(s.dataset.page);
        }
        anchor.current = page;
        snapshot();
        report(page);
      });
    };
    root.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => (root.removeEventListener("scroll", onScroll), cancelAnimationFrame(raf));
  }, [doc, paged, report, snapshot]);

  // Turning slides the pages (like the EPUB reader's "animated" mode); a drag follows the finger.
  const moveTimer = useRef(0);
  const moving = useCallback((on: boolean, ms = 0) => {
    const w = wrapRef.current;
    if (!w) return;
    clearTimeout(moveTimer.current);
    if (on) w.dataset.moving = "";
    if (!on)
      moveTimer.current = window.setTimeout(() => {
        delete w.dataset.moving;
        delete w.dataset.anim;
      }, ms);
  }, []);
  const turnPage = useCallback(
    (side: -1 | 1) => {
      if (reducedMotion()) return showPage(curRef.current + side);
      const w = wrapRef.current;
      if (w) w.dataset.anim = "";
      moving(true);
      showPage(curRef.current + side);
      moving(false, 320);
    },
    [showPage, moving],
  );

  // Zoomed in, the page pans first; a turn only starts from its edge (swipe again to turn).
  const atEdge = useCallback((side: -1 | 1) => {
    const sc = scrollRef.current;
    if (!sc) return true;
    return side > 0 ? sc.scrollLeft >= sc.scrollWidth - sc.clientWidth - 1 : sc.scrollLeft <= 1;
  }, []);

  useEffect(() => {
    const w = wrapRef.current;
    const sc = scrollRef.current;
    const pages = pagesRef.current;
    if (!paged || !doc || !w || !sc || !pages) return;
    // Two-finger sideways trackpad swipe, the same logic as the EPUB reader.
    const swipe = wheelSwipe(turnPage, atEdge);
    w.addEventListener("wheel", swipe, { passive: false });
    // One finger: at the page edge a sideways drag follows the finger and turns on release.
    let sx = 0;
    let sy = 0;
    let t0 = 0;
    let mode: "idle" | "drag" | "native" = "native";
    let edge: { l: boolean; r: boolean } = { l: false, r: false };
    const ok = (side: -1 | 1) => curRef.current + side >= 1 && curRef.current + side <= doc.numPages;
    const start = (e: TouchEvent) => {
      if (e.touches.length !== 1) return void (mode = "native");
      sx = e.touches[0]!.clientX;
      sy = e.touches[0]!.clientY;
      t0 = performance.now();
      edge = { l: atEdge(-1), r: atEdge(1) };
      mode = "idle";
      delete w.dataset.anim;
    };
    const move = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        if (mode === "drag") pages.style.removeProperty("--drag");
        return void (mode = "native");
      }
      if (mode === "native") return;
      const dx = e.touches[0]!.clientX - sx;
      const dy = e.touches[0]!.clientY - sy;
      if (mode === "idle") {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        const side: -1 | 1 = dx < 0 ? 1 : -1;
        const at = side > 0 ? edge.r : edge.l;
        if (Math.abs(dx) > Math.abs(dy) * 1.2 && at && ok(side)) {
          mode = "drag";
          moving(true);
        } else return void (mode = "native");
      }
      if (e.cancelable) e.preventDefault();
      pages.style.setProperty("--drag", `${dx}px`);
    };
    const end = (e: TouchEvent) => {
      if (mode !== "drag") return;
      mode = "native";
      const dx = (e.changedTouches[0]?.clientX ?? sx) - sx;
      const fast = Math.abs(dx) / Math.max(1, performance.now() - t0) > 0.4 && Math.abs(dx) > 30;
      const side: -1 | 1 = dx < 0 ? 1 : -1;
      w.dataset.anim = "";
      pages.style.removeProperty("--drag");
      if ((Math.abs(dx) > sc.clientWidth * 0.25 || fast) && ok(side)) showPage(curRef.current + side);
      moving(false, 320);
    };
    w.addEventListener("touchstart", start, { passive: true });
    w.addEventListener("touchmove", move, { passive: false });
    w.addEventListener("touchend", end);
    w.addEventListener("touchcancel", end);
    return () => {
      w.removeEventListener("wheel", swipe);
      w.removeEventListener("touchstart", start);
      w.removeEventListener("touchmove", move);
      w.removeEventListener("touchend", end);
      w.removeEventListener("touchcancel", end);
    };
  }, [paged, doc, turnPage, atEdge, showPage, moving]);

  // Keys turn pages: arrows, PageUp/PageDown, space. Zoomed in, they pan until the page's edge.
  useEffect(() => {
    if (!paged || !doc) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.target instanceof HTMLElement && e.target.closest("input, textarea, .reader__toc, [role=menu]")) return;
      // A focused button keeps its own space/enter.
      if (e.key === " " && e.target instanceof HTMLElement && e.target.closest("button")) return;
      const sc = scrollRef.current;
      const tall = !!sc && sc.scrollHeight > sc.clientHeight + 1;
      const page = e.key === "PageUp" || e.key === "PageDown" || e.key === " ";
      // A page taller than the screen scrolls with PageUp/PageDown/space before it turns.
      if (page && tall && sc) {
        const up = e.key === "PageUp" || (e.key === " " && e.shiftKey);
        const atEnd = up ? sc.scrollTop <= 1 : sc.scrollTop >= sc.scrollHeight - sc.clientHeight - 1;
        if (!atEnd) return;
      }
      const side: -1 | 1 | 0 = e.key === "ArrowLeft" || e.key === "PageUp" || (e.key === " " && e.shiftKey) ? -1 : e.key === "ArrowRight" || e.key === "PageDown" || e.key === " " ? 1 : 0;
      if (!side || (!page && !atEdge(side))) return;
      e.preventDefault();
      turnPage(side);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [paged, doc, turnPage, atEdge]);

  // While pinching, the pages scale around the fingers (relative to the page column).
  const previewOrigin = (): string => {
    const el = scrollRef.current;
    const pages = pagesRef.current;
    if (!el || !pages) return "50% 0";
    const rect = el.getBoundingClientRect();
    const o = originRef.current;
    const x = o ? o.x - rect.left : el.clientWidth / 2;
    const y = o ? o.y - rect.top : el.clientHeight / 2;
    return `${el.scrollLeft + x - pages.offsetLeft}px ${el.scrollTop + y - pages.offsetTop}px`;
  };

  return (
    <div className="reader__paged" ref={wrapRef}>
      <div className="reader__scroll" ref={scrollRef} data-paged={paged ? "" : undefined}>
        <div
          className="pdf-pages"
          ref={pagesRef}
          data-smooth={smooth ? "" : undefined}
          data-paged={paged ? "" : undefined}
          style={preview !== null ? { transform: `scale(${preview / zoom})`, transformOrigin: previewOrigin() } : undefined}
        >
          {!doc && !previewsOff() && (
            // Before pdf.js has its data: the picture of the page being opened, so there is never a blank screen.
            <div className="pdf-page pdf-page--early" style={{ width }}>
              <img className="pdf-page__preview" src={`/api/books/${book.id}/pages/${anchor.current}.webp?w=1200`} alt="" draggable={false} onError={previewFailed} onLoad={() => (previewWorked(), perf?.shown(String(anchor.current), "preview"))} />
            </div>
          )}
          {doc &&
            Array.from({ length: doc.numPages }, (_, i) => {
              const n = i + 1;
              const near = Math.abs(n - cur) <= 1;
              const slot: React.CSSProperties = paged
                ? { width, aspectRatio: `1 / ${ratio}`, position: n === cur ? "relative" : "absolute", top: 0, left: 0, display: near ? undefined : "none", transform: `translateX(calc(${(n - cur) * (width + 18)}px + var(--drag, 0px)))` }
                : { width, aspectRatio: `1 / ${ratio}` };
              return <div key={i} className="pdf-page" data-page={n} style={slot} />;
            })}
        </div>
      </div>
      {paged && (
        <>
          <button type="button" className="reader__turn reader__turn--prev" aria-label="Previous page" onClick={() => turnPage(-1)} />
          <button type="button" className="reader__turn reader__turn--next" aria-label="Next page" onClick={() => turnPage(1)} />
        </>
      )}
    </div>
  );
}
