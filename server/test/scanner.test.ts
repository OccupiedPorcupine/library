import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import type { ScanResult } from "../src/library.js";
import { startPeriodicScan } from "../src/scanner.js";
import { epub, testConfig } from "./helpers.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const empty = (): ScanResult => ({ imported: 0, skipped: 0, rejected: [], errors: [] });

function recorder() {
  const lines: string[] = [];
  return { lines, log: { info: (m: string) => lines.push(`info ${m}`), warn: (m: string) => lines.push(`warn ${m}`) } };
}

test("periodic scan: runs never overlap, and stop waits for the one in progress", async () => {
  let active = 0;
  let maxActive = 0;
  let runs = 0;
  const slowScan = async () => {
    active++;
    runs++;
    maxActive = Math.max(maxActive, active);
    await wait(30);
    active--;
    return empty();
  };
  const { log } = recorder();
  const s = startPeriodicScan(slowScan, { intervalMs: 5, firstDelayMs: 0, log });
  for (let n = 0; n < 200 && runs < 3; n++) await wait(5);
  await s.stop();
  assert.equal(maxActive, 1);
  assert.ok(runs >= 3, `runs: ${runs}`);
  assert.equal(active, 0);
  const after = runs;
  await wait(40);
  assert.equal(runs, after, "no runs after stop");
});

test("periodic scan: quiet when nothing changes; each rejected file and each new failure is logged once", async () => {
  const results: (ScanResult | Error)[] = [
    empty(),
    { ...empty(), imported: 2, rejected: [{ file: "a.azw3", reason: "DRM" }] },
    { ...empty(), rejected: [{ file: "a.azw3", reason: "DRM" }] },
    new Error("bucket unreachable"),
    new Error("bucket unreachable"),
    { ...empty(), rejected: [{ file: "a.azw3", reason: "DRM" }, { file: "b.mobi", reason: "DRM" }] },
    empty(),
  ];
  let i = 0;
  const done = Promise.withResolvers<void>();
  const scan = async () => {
    const r = results[i++] ?? empty();
    if (i === results.length) done.resolve();
    if (r instanceof Error) throw r;
    return r;
  };
  const { lines, log } = recorder();
  const s = startPeriodicScan(scan, { intervalMs: 1, firstDelayMs: 0, log });
  // The scanner's timer is unref'd (it must not keep the server alive), so hold the event loop open
  // while waiting; otherwise Node can decide nothing is pending and cancel the test.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await done.promise;
  } finally {
    clearInterval(keepAlive);
  }
  await s.stop();
  assert.deepEqual(lines, [
    "info scan: imported 2 new books",
    "warn scan: skipped a.azw3: DRM",
    "warn scan failed: bucket unreachable",
    // a.azw3 was reported before the failure and is still the same, so only b.mobi is new
    "warn scan: skipped b.mobi: DRM",
  ]);
});

test("the app scans storage on its own when SCAN_INTERVAL_MINUTES is set, and not with 0", async () => {
  // 0.001 minutes = 60 ms; the first run comes after at most one interval.
  const b = await buildApp({ ...testConfig(), scanIntervalMinutes: 0.001 }, { logger: false });
  try {
    await b.storage.put("dropped/book.epub", await epub("Dropped In", "Someone"));
    await b.app.ready();
    let titles: string[] = [];
    for (let n = 0; n < 100 && !titles.length; n++) {
      await wait(20);
      titles = (b.db.prepare("SELECT title FROM books").all() as { title: string }[]).map((r) => r.title);
    }
    assert.deepEqual(titles, ["Dropped In"]);
  } finally {
    await b.app.close();
  }

  const off = await buildApp(testConfig(), { logger: false });
  try {
    let called = false;
    off.library.scan = async () => ((called = true), empty());
    await off.app.ready();
    await wait(200);
    assert.equal(called, false);
  } finally {
    await off.app.close();
  }
});
