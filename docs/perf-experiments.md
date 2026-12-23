# Loading experiments: server cache (#74) and smarter fetching ahead (#75)

Two experiments decide whether the reader's loading needs more work, now that PDFs load by range (#69) and
EPUB/CBZ chapter by chapter (#71). Each has a bar it must pass. Both need numbers from the real setup (the NAS,
S3 if used, and reading from outside through Cloudflare), so this page explains how to get them: the switches
that turn on measuring, the harness that plays the scenarios, and the rules for deciding.

Everything here is off by default and costs nothing when off.

## The switches

### Server: storage timing (#74)

In `.env`:

```sh
STORAGE_TIMING=true       # Server-Timing header on every response that read from storage
STORAGE_TIMING_LOG=true   # optional: one log line per such request as well
```

Restart the server. Every response that read from storage (the book file's range route, the EPUB/CBZ entry route,
covers) then carries a header like this:

```
Server-Timing: storage;dur=4.2;desc="reads=1 bytes=262144", storage-ttfb;dur=1.3, app;dur=6.0
```

- `storage`: total time of the storage reads for this request (they run one after another, so they add up).
  `desc` has the number of reads and the bytes they returned.
- `storage-ttfb`: time to the first byte of the first read, counted from asking the driver (`stat` and open on
  disk or a NAS mount, the `GetObject` round trip on S3).
- `app`: time from the request arriving to the response headers going out.
- Whole-file downloads are streamed, so their header has only `storage-open` (time to open the read); the log
  line, written when the response is done, has the full numbers.

The log line looks like `{"storageTiming":{"url":"/api/books/…/file","status":206,"reads":1,"bytes":262144,"ttfbMs":1.3,"readMs":4.2,"totalMs":6.0},"msg":"storage timing"}`.

It wraps the Storage interface, so local disk, the NAS mount and S3 are all covered. Range reads up to 16 MB are
read in full before the response starts, so the header can say how long the whole read took; that moves the read
in front of the headers but doesn't change the bytes or the total time. Turn it off again when done.

Browsers show `Server-Timing` in devtools (Network → a request → Timing) and to scripts only in secure contexts
(https, or localhost). Over plain http on the tailnet use the harness, which reads the header itself.

### Reader: perf recorder (#75, and the browser side of #74)

Either add `&debug=perf` to the reader's address (`…/#read=<book id>&debug=perf`, kept for the tab), or run this
once in the browser console:

```js
localStorage.setItem("reader:perf", "1")   // removeItem to turn it off
```

Then open a book. The reader records, for the open and every page turn and jump:

- the wait until the first picture of the page is on screen (for PDFs often the server's preview, #72) and until
  the page itself is drawn (by pdf.js, or laid out by foliate-js);
- the bytes each request brought over the network, and which page or chapter they were for;
- wasted bytes: bytes for pages or chapters that never came on screen during the session. For PDFs a page counts
  as on screen once the reader moved to it, so this is meant for paged reading (the default); in scroll mode it
  over-counts. Requests that belong to no page (the file's first block, the entry list, search) are "overhead".
- the `Server-Timing` storage time of each request, when the server sends it and the page is a secure context.

In the console: `__readerPerf.table()` prints the summary, `__readerPerf.summary()` returns it (with every move
in `navs`), `__readerPerf.reset()` starts over. The recorder is its own chunk, loaded only when switched on.

### Reader: direction-aware fetching ahead (#75's cheapest policy)

```js
localStorage.setItem("reader:fetch-ahead", "direction")   // removeItem to go back to the fixed look-ahead
localStorage.setItem("reader:fetch-ahead-n", "4")          // optional: how far ahead (default 4)
```

Paging steadily forward (two steps in a row), it fetches further ahead: PDF pages n+2 to n+4 (the paged reader
already draws n+1), and EPUB/CBZ chapters i+1 to i+4 with none behind. After a jump or going back, only ±1. A PDF
page is fetched without drawing it (pdf.js builds its operator list, which reads its content and images), one at a
time, a moment after the move. It is off by default and stays off until #75 decides to keep it.

## The harness

`scripts/perf/run.mjs` signs in, opens books in headless Chromium with the recorder on, plays the scenarios and
prints a markdown table (and, with `PERF_OUT`, every number as JSON). Setup, once:

```sh
cd scripts/perf
npm install
npx playwright install chromium
```

A run against the real deployment:

```sh
LIBRARY_URL=https://<your library address> \
PERF_BOOKS="<a 500+ page PDF title>,<a large EPUB title>" \
PERF_PROFILES=none,4g PERF_POLICIES=fixed,direction \
node run.mjs | tee results.md
```

It asks for the username and password (or reads `LIBRARY_USER` / `LIBRARY_PASSWORD`). Nothing is saved. If the
site is behind Cloudflare Access, pass a service token as headers:
`PERF_HEADERS='{"CF-Access-Client-Id":"…","CF-Access-Client-Secret":"…"}'`. The reader's progress writes are
answered by the harness, so your reading positions stay as they are.

| Setting | Default | Meaning |
|---|---|---|
| `PERF_SCENARIOS` | all | `open1`, `open400` (open at page 1 / page 400; for EPUBs the chapter two thirds in), `turns`, `toc`, `search` |
| `PERF_PROFILES` | `none` | `none`, `4g` (170 ms, 9 Mbit/s down, devtools' "Fast 4G"), `high-rtt` (300 ms, 20 Mbit/s) |
| `PERF_POLICIES` | `fixed` | `fixed` (the app as shipped), `direction` |
| `PERF_REPEAT` | 1 | run everything n times; with 2, run 1 is cold and run 2 warm on the server |
| `PERF_TURNS` | 50 | page turns in `turns` |
| `PERF_DWELL_MS` | 800 | reading time between moves (shorter is skimming) |
| `PERF_JUMPS` | 8 | contents jumps in `toc` (each followed by two turns), hits visited in `search` |
| `PERF_SEARCH` | `the` | the word to search for |

Runs made at different times or places (home, outside) can be put in one table afterwards:
`PERF_OUT=home.json node run.mjs`, then `PERF_OUT=outside.json node run.mjs`, then
`node run.mjs --report home.json outside.json`.

Every scenario runs in a fresh browser profile, so nothing is cached on the device at its start. Page turns use
the keyboard, contents jumps and search hits go through the same code as the panels. Slide animations are off
(reduced motion), so a wait is loading and drawing only.

The throttling is Chrome's own (devtools'), which adds latency per request rather than per packet: good for
comparing policies, rougher than a real phone network. The real thing (a phone outside, through Cloudflare) is
the final word when the numbers are close.

### Columns

- **Wait to first picture / to page drawn**: median and 90th percentile of the moves in the scenario, in ms. For
  `open1`/`open400` it is the time since the page started loading.
- **Waits >100 ms**: moves whose first picture took longer than 100 ms, #75's "visible waits".
- **Fetched / Wasted**: MB over the network during the scenario (after the book was open, except for the opens).
- **Storage share of request time**: the server's storage time (`Server-Timing`) as a share of the time the
  browser waited for those requests end to end: summed over the scenario, and the median per request. Needs
  `STORAGE_TIMING=true` on the server.

## Running the experiments

### #74: is a server-side cache in front of the NAS/S3 worth it?

For each storage backend the library can use (local disk, the NAS mount, S3 if used), with `STORAGE_TIMING=true`:

1. Put the same 500+ page PDF (and a large EPUB) on that backend.
2. **Cold:** drop the server's caches first: restart the NAS mount (or the NAS), or on Linux
   `sync; echo 3 | sudo tee /proc/sys/vm/drop_caches` for the OS page cache. For S3/MinIO, restart the S3 server.
3. Run `PERF_SCENARIOS=open1,open400,turns PERF_REPEAT=2` from home Wi-Fi (Tailscale direct) and from outside
   (through Cloudflare; a phone hotspot works). Run 1 is cold, run 2 warm.
4. Note the storage share and the storage read times per scenario, and the open times of run 1 vs run 2.

**Decide** (from #74):
- **Build the cache** if storage time is more than ~30% of end-to-end request time in any common scenario, or NAS
  cold reads add more than ~200 ms to opening a book (open time of a cold run minus a warm run, or the cold
  `storage-ttfb`).
- **Otherwise** close #74 with the numbers as a comment.

If it is worth building: an LRU of the first few MB of every book and the ranges recently read, on local disk,
capped in size. Write the design up in a follow-up issue.

### #75: does smarter fetching ahead help?

On the storage the library really uses, run all scenarios with `PERF_POLICIES=fixed,direction` at home
(`PERF_PROFILES=none`), over Cloudflare from outside (`none`, the network is real), and with `PERF_PROFILES=4g`.
The harness prints a verdict per scenario under the table.

**Decide** (from #75):
- **Keep a policy** only if it cuts the median page-turn wait by at least ~30% or removes visible waits in a
  scenario, without more than doubling the wasted bytes.
- **Otherwise** keep the simple fixed look-ahead and close #75 with the numbers.

The other ideas in #75 (fetching on TOC hover, honouring `saveData`/`effectiveType`, adaptive chunk size) are
not built. Try them only if the direction-aware numbers show waits that look-ahead could have hidden.

## Measuring by hand

With the recorder on, read normally on a phone or laptop for a while, then run `__readerPerf.table()` in the
console (Safari: Develop → the device → the page). Devtools' Network panel shows `Server-Timing` per request
under Timing (https or localhost only).
