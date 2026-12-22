/**
 * Periodic storage scan (#3): picks up books copied into the storage folder or bucket without an
 * upload. Polling works the same for a local folder and S3, where a filesystem watch can't.
 *
 * Runs never overlap: the next one is scheduled only after the last has finished (and a manual scan
 * in progress is joined, see Library.scan). It stays quiet when nothing changed: it logs imports,
 * each file it can't import once, and a failure only when it differs from the last one.
 */
import type { ScanResult } from "./library.js";

export interface ScanLog {
  info(msg: string): void;
  warn(msg: string): void;
}

export interface PeriodicScan {
  /** Cancels future runs and resolves once a run in progress has finished. */
  stop(): Promise<void>;
}

/** Logs what scans find, without repeating itself while nothing changes. */
export function reportScans(log: ScanLog) {
  /** Files already reported as not importable, with the reason, so each is logged once. */
  let reported = new Set<string>();
  let lastProblem = "";
  return {
    done(r: ScanResult) {
      if (r.imported) log.info(`scan: imported ${r.imported} new book${r.imported === 1 ? "" : "s"}`);
      const now = new Set<string>();
      for (const x of r.rejected) {
        const key = `${x.file}\n${x.reason}`;
        now.add(key);
        if (!reported.has(key)) log.warn(`scan: skipped ${x.file}: ${x.reason}`);
      }
      reported = now;
      const problem = r.errors.map((e) => `${e.file}: ${e.reason}`).join("; ");
      if (problem && problem !== lastProblem) log.warn(`scan: couldn't read ${r.errors.length} file(s), will retry: ${problem}`);
      lastProblem = problem;
    },
    failed(e: Error) {
      const problem = `scan failed: ${e.message}`;
      if (problem !== lastProblem) log.warn(problem);
      lastProblem = problem;
    },
  };
}

export function startPeriodicScan(
  scan: () => Promise<ScanResult>,
  opts: { intervalMs: number; firstDelayMs?: number; log: ScanLog },
): PeriodicScan {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let stopped = false;
  const reporter = reportScans(opts.log);

  const tick = () => {
    timer = null;
    running = scan()
      .then(reporter.done, reporter.failed)
      .finally(() => {
        running = null;
        schedule(opts.intervalMs);
      });
  };

  const schedule = (ms: number) => {
    if (stopped) return;
    timer = setTimeout(tick, ms);
    timer.unref();
  };

  schedule(opts.firstDelayMs ?? opts.intervalMs);
  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      await running;
    },
  };
}
