/**
 * Sync after an upload (#105): any upload, through the app or by copying files into the storage
 * folder, is followed by a storage scan a few seconds after things go quiet. The periodic scan
 * (scanner.ts) stays as the fallback for storage that can't be watched (S3, changes made on a NAS).
 */
import type { ScanResult } from "./library.js";
import { reportScans, type ScanLog } from "./scanner.js";

export interface Syncer {
  /** Something was uploaded or changed: scan once nothing has happened for `delayMs`. */
  poke(): void;
  /** Cancels a waiting scan and resolves once a running one has finished. */
  stop(): Promise<void>;
}

export function startSyncer(scan: () => Promise<ScanResult>, opts: { delayMs: number; log: ScanLog }): Syncer {
  const reporter = reportScans(opts.log);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let stopped = false;

  const poke = () => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, opts.delayMs);
    timer.unref();
  };

  const run = () => {
    timer = null;
    // A change during a scan may have been missed by it: look again once it is done.
    if (running) return void running.then(poke);
    running = scan()
      .then(
        (r) => {
          reporter.done(r);
          // A file was still being copied: come back for it.
          if (r.copying) poke();
        },
        (e: Error) => reporter.failed(e),
      )
      .finally(() => {
        running = null;
      });
  };

  return {
    poke,
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      await running;
    },
  };
}
