/**
 * Debug switches for the loading experiments (#74, #75); everything is off unless asked for, and the code
 * behind them is loaded only then, as its own chunks, so the app's first download doesn't grow.
 *
 * - `localStorage["reader:perf"] = "1"`, or `debug=perf` in the page's hash (`#read=<id>&debug=perf`, kept
 *   for the tab's session): the reader records how long each page turn, jump and open waits until the page
 *   is drawn, and what was downloaded (readerPerf.ts). `window.__readerPerf.table()` prints a summary.
 * - `localStorage["reader:fetch-ahead"] = "direction"`: try the direction-aware look-ahead (fetchAhead.ts)
 *   instead of the fixed neighbours. Off by default, whatever the measurements say, until #75 decides.
 */
import type { FetchAhead } from "./fetchAhead";
import type { PerfRecorder } from "./readerPerf";

/** The recorder while measuring, else null (call sites use `perf?.x()`). */
export let perf: PerfRecorder | null = null;
/** The look-ahead policy being tried, else null (the reader's fixed look-ahead). */
export let ahead: FetchAhead | null = null;
let loading: Promise<void> | null = null;

const read = (store: () => Storage, key: string) => {
  try {
    return store().getItem(key);
  } catch {
    return null;
  }
};

export function perfOn(): boolean {
  if (/(?:^#|&)debug=perf(?:&|$)/.test(location.hash)) {
    try {
      sessionStorage.setItem("reader:perf", "1");
    } catch {
      /* private mode: this page view only */
    }
    return true;
  }
  return read(() => localStorage, "reader:perf") === "1" || read(() => sessionStorage, "reader:perf") === "1";
}

/** Loads whatever is switched on. Resolves at once (and loads nothing) when nothing is. */
export function loadPerfTools(): Promise<void> {
  if (loading) return loading;
  const measuring = perfOn();
  const policy = read(() => localStorage, "reader:fetch-ahead");
  if (!measuring && policy !== "direction") return (loading = Promise.resolve());
  loading = Promise.all([
    measuring ? import("./readerPerf").then((m) => void (perf = m.startRecorder())) : null,
    policy === "direction" ? import("./fetchAhead").then((m) => void (ahead = m.directionAware())) : null,
  ]).then(
    () => {},
    (e) => console.warn("perf tools failed to load", e),
  );
  return loading;
}
