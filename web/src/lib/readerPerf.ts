/**
 * The reader's measurements for experiment #75 (and the browser half of #74). Loaded only when switched on
 * (perfDebug.ts), as its own chunk.
 *
 * For every open, page turn and jump: how long until the page was on screen, both the first picture (the
 * server's preview of a PDF page, #72) and the page itself (drawn by pdf.js, or laid out by foliate-js).
 *
 * For the downloads (Resource Timing, so the loaders are untouched): the bytes each request brought over the
 * network, and which page or chapter they were for. A PDF page's range requests are the ones started while
 * that page was being drawn or fetched ahead (shared evenly when several were); a preview belongs to its page;
 * an EPUB/CBZ entry to its chapter or comic page. Bytes for a page or chapter that never came on screen during
 * the session are "wasted". Requests that belong to no page (the file's first block, the entry list, search)
 * are "overhead".
 *
 * Also the `Server-Timing` storage time the server adds with STORAGE_TIMING=true (#74), set against each
 * request's time end to end. Browsers expose it only in secure contexts (https, or localhost).
 *
 * `window.__readerPerf`: `summary()`, `table()`, `reset()`, plus `settled()`, `toc()`, `go()`, `search()` and
 * `goHit()` for scripts/perf, which drives sessions headlessly.
 */
import type { FoliateView } from "foliate-js/view.js";
import type { BookSearcher, SearchHit } from "./bookSearch";

type Kind = "open" | "turn" | "jump";

export interface NavRecord {
  kind: Kind;
  target: string;
  /** ms from the start of the move until the first picture of the page (preview or page). */
  visibleMs: number | null;
  /** ms until the page itself was drawn. */
  drawnMs: number | null;
  previewMs: number | null;
  /** When the move started, in ms since the page loaded (an open's wait since the click is `at + visibleMs`). */
  at: number;
}

interface Pending {
  kind: Kind;
  target: string;
  t0: number;
  previewAt?: number;
  drawnAt?: number;
  /** foliate: any relocate ends the move, wherever it lands. */
  anyTarget: boolean;
}

interface Fetch {
  url: string;
  start: number;
  end: number;
  /** Bytes over the network (0 when served from the HTTP cache). */
  bytes: number;
  cached: boolean;
  /** Who the bytes were for: page numbers (PDF) or section indexes (foliate), as strings. */
  owners: string[];
  storageMs: number | null;
  storageTtfbMs: number | null;
}

export interface Controls {
  go: (target: string) => void;
  toc: () => string[];
  search: { current: BookSearcher | null };
}

/** A wait the reader notices (#75's "visible waits"). */
export const VISIBLE_WAIT_MS = 100;
/** A move that hasn't drawn after this long is given up on (counted as a timeout). */
const GIVE_UP_MS = 30_000;

const median = (xs: number[]) => quantile(xs, 0.5);
function quantile(xs: number[], q: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * q;
  const lo = Math.floor(i);
  return s[lo]! + (s[Math.ceil(i)]! - s[lo]!) * (i - lo);
}
const r1 = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);

export class PerfRecorder {
  bookId = "";
  format = "";
  navs: NavRecord[] = [];
  timeouts = 0;
  private pending: Pending | null = null;
  private waiters: (() => void)[] = [];
  private fetches: Fetch[] = [];
  /** Open intervals of work per page/section: [target, start, end|null]. */
  private work: [string, number, number | null][] = [];
  /** Pages or sections that were on screen at some point. */
  private seen = new Set<string>();
  /** foliate: entry name -> section index. */
  private sectionOf = new Map<string, string>();
  private controls: Controls | null = null;
  private lastHits: SearchHit[] = [];
  private observer: PerformanceObserver | null = null;
  private giveUp = 0;

  constructor() {
    try {
      performance.setResourceTimingBufferSize(100_000);
    } catch {
      /* old browser */
    }
    this.observer = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) this.onResource(e as PerformanceResourceTiming);
    });
    this.observer.observe({ type: "resource", buffered: true });
  }

  /** A book is being opened at `target` (page number, or a CFI/fraction for foliate; "" for its start). */
  book(id: string, format: string, target: string) {
    this.bookId = id;
    this.format = format;
    this.sectionOf.clear();
    if (format === "pdf") this.seen.add(target || "1");
    this.start("open", target || "1", format !== "pdf");
  }

  /** A move started. PDF passes the page it leaves; a step of one page is a turn, anything else a jump. */
  nav(target: string, from?: string) {
    // PDF pages count as seen once moved to (drawing the neighbours ahead doesn't make them seen).
    this.seen.add(target);
    // Jumps made while opening (restoring the saved place) are part of the open.
    if (this.pending?.kind === "open") return;
    const kind: Kind = from !== undefined && Math.abs(Number(target) - Number(from)) === 1 ? "turn" : "jump";
    this.start(kind, target, false);
    this.checkDrawn();
  }

  /** foliate moves: wrap the view so turns and jumps are timed until the next relocate. */
  foliate(view: FoliateView) {
    const v = view as unknown as Record<string, (...a: unknown[]) => unknown>;
    // goLeft/goRight call next/prev or goTo themselves: only the outermost call is a move.
    let inside = false;
    const wrap = (name: string, kind: Kind) => {
      const orig = v[name];
      if (typeof orig !== "function") return;
      v[name] = (...args: unknown[]) => {
        if (inside) return orig.apply(view, args);
        if (this.pending?.kind !== "open") this.start(kind, String(args[0] ?? ""), true);
        inside = true;
        try {
          return orig.apply(view, args);
        } finally {
          inside = false;
        }
      };
    };
    for (const m of ["goLeft", "goRight", "next", "prev"]) wrap(m, "turn");
    for (const m of ["goTo", "goToFraction"]) wrap(m, "jump");
    view.addEventListener("relocate", (e) => {
      const d = (e as CustomEvent<{ section?: { current: number } }>).detail;
      const sections = (view as unknown as { book?: { sections?: { id?: string }[] } }).book?.sections;
      if (sections && !this.sectionOf.size) sections.forEach((s, i) => s.id && this.sectionOf.set(s.id, String(i)));
      const at = String(d.section?.current ?? 0);
      this.seen.add(at);
      this.shown(at, "page");
    });
  }

  /** A page (PDF page number, or foliate section index) is on screen: its preview, or the page itself. */
  shown(target: string, how: "preview" | "page") {
    const p = this.pending;
    if (!p || (!p.anyTarget && p.target !== target)) return;
    const t = performance.now();
    if (how === "preview") p.previewAt ??= t;
    else p.drawnAt ??= t;
    if (p.drawnAt !== undefined) this.finish();
  }

  /** The reader is fetching or drawing `target`; call the returned function when done. */
  working(target: string): () => void {
    const w: [string, number, number | null] = [target, performance.now(), null];
    this.work.push(w);
    return () => void (w[2] ??= performance.now());
  }

  attach(controls: Controls) {
    this.controls = controls;
  }

  /** Resolves when the current move has drawn (or given up). */
  settled(): Promise<void> {
    if (!this.pending) return Promise.resolve();
    return new Promise((r) => this.waiters.push(r));
  }

  toc(): string[] {
    return this.controls?.toc() ?? [];
  }

  go(target: string) {
    this.controls?.go(target);
  }

  /** Runs an in-book search the way the search box does; returns the hits' targets. */
  async search(query: string): Promise<string[]> {
    const s = this.controls?.search.current;
    if (!s) return [];
    const hits: SearchHit[] = [];
    await s.run(query, (h) => hits.push(...h), () => {}, () => false);
    this.lastHits = hits;
    return hits.map((h) => h.target);
  }

  /** Jumps to hit `i` of the last search, the way clicking it does. */
  goHit(i: number) {
    const hit = this.lastHits[i];
    if (hit) this.controls?.search.current?.go(hit);
  }

  reset() {
    this.navs = [];
    this.fetches = [];
    this.work = this.work.filter((w) => w[2] === null);
    this.seen.clear();
    this.timeouts = 0;
  }

  summary() {
    const by = (kind: Kind) => {
      const ns = this.navs.filter((n) => n.kind === kind);
      const vis = ns.map((n) => n.visibleMs).filter((x): x is number => x !== null);
      const drawn = ns.map((n) => n.drawnMs).filter((x): x is number => x !== null);
      return {
        count: ns.length,
        visibleMedian: r1(median(vis)),
        visibleP90: r1(quantile(vis, 0.9)),
        drawnMedian: r1(median(drawn)),
        drawnP90: r1(quantile(drawn, 0.9)),
        drawnMax: r1(drawn.length ? Math.max(...drawn) : null),
        visibleWaits: vis.filter((x) => x > VISIBLE_WAIT_MS).length,
      };
    };
    const owned = new Map<string, number>();
    let overhead = 0;
    let fetched = 0;
    let cachedRequests = 0;
    for (const f of this.fetches) {
      if (f.cached) cachedRequests++;
      fetched += f.bytes;
      if (!f.owners.length) overhead += f.bytes;
      for (const o of f.owners) owned.set(o, (owned.get(o) ?? 0) + f.bytes / f.owners.length);
    }
    let wasted = 0;
    for (const [o, b] of owned) if (!this.seen.has(o)) wasted += b;
    const timed = this.fetches.filter((f) => f.storageMs !== null && !f.cached);
    const storageMs = timed.reduce((s, f) => s + f.storageMs!, 0);
    const e2eMs = timed.reduce((s, f) => s + (f.end - f.start), 0);
    return {
      book: this.bookId,
      format: this.format,
      open: by("open"),
      turn: by("turn"),
      jump: by("jump"),
      timeouts: this.timeouts,
      bytes: { fetched: Math.round(fetched), wasted: Math.round(wasted), overhead: Math.round(overhead), requests: this.fetches.length - cachedRequests, cachedRequests },
      storage: {
        requests: timed.length,
        storageMs: r1(storageMs),
        endToEndMs: r1(e2eMs),
        share: timed.length ? r1((100 * storageMs) / e2eMs) : null,
        medianShare: r1(median(timed.map((f) => (100 * f.storageMs!) / Math.max(1, f.end - f.start)))),
      },
      navs: this.navs,
    };
  }

  /** Prints the summary as console tables. */
  table() {
    const s = this.summary();
    console.table({ open: s.open, turn: s.turn, jump: s.jump });
    console.table({ bytes: s.bytes, storage: s.storage });
    return s;
  }

  private start(kind: Kind, target: string, anyTarget: boolean) {
    if (this.pending) this.finish();
    this.pending = { kind, target, t0: performance.now(), anyTarget };
    clearTimeout(this.giveUp);
    this.giveUp = window.setTimeout(() => {
      this.timeouts++;
      this.finish();
    }, GIVE_UP_MS);
  }

  /** A PDF page that is already drawn (fetched and drawn ahead) ends the move at once. */
  private checkDrawn() {
    const p = this.pending;
    if (!p || this.format !== "pdf") return;
    const slot = document.querySelector<HTMLElement>(`.pdf-page[data-page="${CSS.escape(p.target)}"]`);
    if (!slot) return;
    const preview = slot.querySelector<HTMLImageElement>("img.pdf-page__preview");
    if (preview?.complete && preview.naturalWidth) p.previewAt = p.t0;
    if (slot.querySelector("canvas") && !slot.classList.contains("is-stale")) {
      p.drawnAt = p.t0;
      this.seen.add(p.target);
      this.finish();
    }
  }

  private finish() {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    clearTimeout(this.giveUp);
    const ms = (t?: number) => (t === undefined ? null : r1(t - p.t0));
    const drawn = ms(p.drawnAt);
    const preview = ms(p.previewAt);
    const visible = preview === null ? drawn : drawn === null ? preview : Math.min(preview, drawn);
    this.navs.push({ kind: p.kind, target: p.target, visibleMs: visible, drawnMs: drawn, previewMs: preview, at: Math.round(p.t0) });
    for (const w of this.waiters.splice(0)) w();
  }

  private onResource(e: PerformanceResourceTiming) {
    if (!this.bookId) return;
    const url = new URL(e.name, location.href);
    const base = `/api/books/${this.bookId}/`;
    if (!url.pathname.startsWith(base)) return;
    const rest = url.pathname.slice(base.length);
    const cached = e.transferSize === 0 && e.encodedBodySize > 0;
    const st = (name: string) => e.serverTiming?.find((t) => t.name === name)?.duration ?? null;
    const f: Fetch = {
      url: rest,
      start: e.startTime,
      end: e.responseEnd,
      bytes: cached ? 0 : e.encodedBodySize || e.transferSize,
      cached,
      owners: [],
      storageMs: st("storage"),
      storageTtfbMs: st("storage-ttfb"),
    };
    const preview = /^pages\/(\d+)\.webp/.exec(rest);
    if (preview) f.owners = [preview[1]!];
    else if (rest.startsWith("entry/")) {
      const name = rest.slice("entry/".length).split("/").map(decodeURIComponent).join("/");
      const section = this.sectionOf.get(name);
      // Chapter text belongs to its chapter; images and styles load when a chapter is laid out, so they were used.
      f.owners = section === undefined ? ["(laid out)"] : [section];
      if (section === undefined) this.seen.add("(laid out)");
    } else if (rest === "file") {
      // Range requests: for the pages being drawn or fetched ahead when the request went out.
      const at = e.startTime;
      f.owners = [...new Set(this.work.filter(([, s, end]) => s <= at && (end === null || end >= at)).map(([t]) => t))];
    }
    this.fetches.push(f);
  }
}

declare global {
  interface Window {
    __readerPerf?: PerfRecorder;
  }
}

/** One recorder per page load, shared by every book opened in it. */
export function startRecorder(): PerfRecorder {
  window.__readerPerf ??= new PerfRecorder();
  return window.__readerPerf;
}
