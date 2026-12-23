// Measurement harness for the loading experiments #74 (server cache in front of NAS/S3?) and #75 (smarter
// fetching ahead?). It signs in to a running library, opens books in headless Chromium with the reader's perf
// recorder switched on, plays the scenarios from the issues and prints a markdown table.
//
//   cd scripts/perf && npm install && npx playwright install chromium
//   LIBRARY_URL=https://books.example.com PERF_BOOKS="Some Big Scan,Some Novel" node run.mjs
//
// Settings (environment variables; nothing is ever hard-coded or written to disk except PERF_OUT):
//   LIBRARY_URL         base URL of the library (required)
//   LIBRARY_USER        username; asked for when missing
//   LIBRARY_PASSWORD    password; asked for (hidden) when missing
//   PERF_HEADERS        optional JSON object of extra request headers, e.g. a Cloudflare Access service token
//   PERF_BOOKS          comma-separated book ids or title fragments (required)
//   PERF_PROFILES       network profiles: none, 4g, high-rtt (default: none)
//   PERF_POLICIES       look-ahead: fixed (the app's default), direction (#75's experiment) (default: fixed)
//   PERF_SCENARIOS      open1, open400, turns, toc, search (default: all)
//   PERF_REPEAT         run every combination this many times (default 1; 2 shows cold vs warm server caches)
//   PERF_TURNS          page turns in "turns" (default 50)
//   PERF_DWELL_MS       reading time between moves (default 800)
//   PERF_JUMPS          TOC jumps / search hits visited (default 8)
//   PERF_SEARCH         word to search for in "search" (default "the")
//   PERF_OUT            also write every result as JSON to this file
//   PERF_HEADED=1       show the browser
//
// Reading progress is not touched: the harness answers the reader's progress writes itself.
//
//   node run.mjs --report a.json [b.json ...]   prints the table again from PERF_OUT files (e.g. home + outside)
import fs from "node:fs";
import readline from "node:readline";
import { chromium } from "playwright";

const env = (k, d) => (process.env[k] === undefined || process.env[k] === "" ? d : process.env[k]);
const list = (k, d) => env(k, d).split(",").map((s) => s.trim()).filter(Boolean);

const REPORT = process.argv.includes("--report") ? process.argv.slice(process.argv.indexOf("--report") + 1) : null;
const BASE = env("LIBRARY_URL", "").replace(/\/+$/, "");
if (!BASE && !REPORT) fail("Set LIBRARY_URL to the library's address, e.g. LIBRARY_URL=http://localhost:8080");
const BOOKS = list("PERF_BOOKS", "");
if (!BOOKS.length && !REPORT) fail("Set PERF_BOOKS to one or more book ids or title fragments, comma-separated");
const PROFILES = list("PERF_PROFILES", "none");
const POLICIES = list("PERF_POLICIES", "fixed");
const SCENARIOS = list("PERF_SCENARIOS", "open1,open400,turns,toc,search");
const REPEAT = Number(env("PERF_REPEAT", "1"));
const TURNS = Number(env("PERF_TURNS", "50"));
const DWELL = Number(env("PERF_DWELL_MS", "800"));
const JUMPS = Number(env("PERF_JUMPS", "8"));
const SEARCH = env("PERF_SEARCH", "the");
const HEADERS = JSON.parse(env("PERF_HEADERS", "{}"));

/** Network profiles, applied with Chrome's own throttling (per request latency, like devtools). */
const NETWORK = {
  none: null,
  // devtools' "Fast 4G"
  "4g": { latency: 170, downloadThroughput: (9e6 / 8) | 0, uploadThroughput: (1.5e6 / 8) | 0 },
  // a good line far away, e.g. through a tunnel on another continent
  "high-rtt": { latency: 300, downloadThroughput: (20e6 / 8) | 0, uploadThroughput: (5e6 / 8) | 0 },
};
for (const p of PROFILES) if (!(p in NETWORK)) fail(`Unknown profile "${p}" (use ${Object.keys(NETWORK).join(", ")})`);
for (const p of POLICIES) if (p !== "fixed" && p !== "direction") fail(`Unknown policy "${p}" (use fixed, direction)`);

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

function ask(question, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      // Echo nothing while the password is typed.
      rl._writeToOutput = (s) => {
        if (s.startsWith(question)) process.stdout.write(question);
      };
    }
    rl.question(question, (a) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(a);
    });
  });
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = (s.length - 1) / 2;
  return (s[Math.floor(m)] + s[Math.ceil(m)]) / 2;
};
const mb = (b) => (b / 1e6).toFixed(2);
const fmt = (x) => (x === null || x === undefined ? "–" : Math.round(x));

async function signIn(browser) {
  const user = env("LIBRARY_USER", "") || (await ask("Username: "));
  const password = env("LIBRARY_PASSWORD", "") || (await ask("Password: ", true));
  const ctx = await browser.newContext({ extraHTTPHeaders: HEADERS });
  const res = await ctx.request.post(`${BASE}/api/auth/login`, { data: { username: user, password } });
  if (!res.ok()) fail(`Sign-in failed: ${res.status()} ${await res.text()}`);
  const cookies = await ctx.cookies();
  const lib = await ctx.request.get(`${BASE}/api/library`);
  if (!lib.ok()) fail(`Could not read the library: ${lib.status()}`);
  const data = await lib.json();
  const all = [...data.shelves.flatMap((s) => s.books), ...data.unshelved];
  const books = [];
  for (const want of BOOKS) {
    const b = all.find((x) => x.id === want) ?? all.find((x) => x.title.toLowerCase().includes(want.toLowerCase()));
    if (!b) fail(`No book matches "${want}"`);
    const detail = await (await ctx.request.get(`${BASE}/api/books/${b.id}`)).json();
    books.push(detail);
  }
  await ctx.close();
  return { cookies, books };
}

/** Where "page 1" and "page 400" are: page numbers for PDFs, contents entries (by position) for the rest. */
function places(book) {
  const toc = book.format === "pdf" ? book.toc.filter((t) => t.page).map((t) => String(t.page)) : book.toc.filter((t) => t.href).map((t) => t.href);
  if (book.format === "pdf") {
    const pages = book.pageCount || 1;
    return { first: "1", deep: String(Math.min(400, pages)), middle: String(Math.max(1, Math.round(pages / 6))), toc };
  }
  const at = (f) => toc[Math.min(toc.length - 1, Math.floor(toc.length * f))] ?? "";
  return { first: toc[0] ?? "", deep: at(0.67), middle: at(0.1), toc };
}

async function runOne(browser, cookies, book, profile, policy, scenario) {
  const ctx = await browser.newContext({
    extraHTTPHeaders: HEADERS,
    reducedMotion: "reduce", // no slide animations: a turn's wait is loading and drawing only
    serviceWorkers: "block", // keeps every request visible to the throttling
    viewport: { width: 1280, height: 900 },
  });
  await ctx.addCookies(cookies);
  await ctx.addInitScript((policy) => {
    localStorage.setItem("reader:perf", "1");
    localStorage.setItem("reader:pdf-mode", "pages");
    if (policy === "direction") localStorage.setItem("reader:fetch-ahead", "direction");
    else localStorage.removeItem("reader:fetch-ahead");
  }, policy);
  // Leave the reader's real progress alone.
  await ctx.route(/\/api\/books\/[^/]+\/(progress|finished)$/, (r) => r.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' }));
  const page = await ctx.newPage();
  if (NETWORK[profile]) {
    const cdp = await ctx.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", { offline: false, ...NETWORK[profile] });
  }
  // Every request for this book: time end to end (as the browser saw it) and the server's storage time.
  const requests = [];
  page.on("requestfinished", async (req) => {
    if (!req.url().includes(`/api/books/${book.id}/`)) return;
    const res = await req.response().catch(() => null);
    if (!res) return;
    const t = req.timing();
    const st = (await res.allHeaders().catch(() => ({})))["server-timing"] ?? "";
    const metric = (name) => {
      const m = new RegExp(`(?:^|,\\s*)${name};dur=([\\d.]+)`).exec(st);
      return m ? Number(m[1]) : null;
    };
    requests.push({ url: req.url(), status: res.status(), e2e: t.responseEnd, storage: metric("storage"), ttfb: metric("storage-ttfb"), app: metric("app"), at: Date.now() });
  });

  const p = places(book);
  const open = async (at) => {
    await page.goto(`${BASE}/#read=${encodeURIComponent(book.id)}&at=${encodeURIComponent(at)}&debug=perf`);
    await page.waitForFunction(() => window.__readerPerf?.navs.length > 0, null, { timeout: 60_000 });
  };
  const settle = () => page.evaluate(() => Promise.race([window.__readerPerf.settled(), new Promise((r) => setTimeout(r, 30_000))]));
  const dwell = () => page.waitForTimeout(DWELL);
  const reset = async () => {
    await settle();
    await page.waitForTimeout(300);
    await page.evaluate(() => window.__readerPerf.reset());
    requests.length = 0;
  };
  const turn = async () => {
    await page.keyboard.press("ArrowRight");
    await settle();
    await dwell();
  };

  let since = null;
  try {
    if (scenario === "open1" || scenario === "open400") {
      await open(scenario === "open1" ? p.first : p.deep);
      await settle();
      since = await page.evaluate(() => {
        const n = window.__readerPerf.navs[0];
        return { visible: n.visibleMs === null ? null : n.at + n.visibleMs, drawn: n.drawnMs === null ? null : n.at + n.drawnMs };
      });
      await page.waitForTimeout(1000); // the look-ahead's requests count too
    } else if (scenario === "turns") {
      await open(p.middle);
      await reset();
      for (let i = 0; i < TURNS; i++) await turn();
    } else if (scenario === "toc") {
      await open(p.first);
      await reset();
      // Study mode: far apart and back again, reading a couple of pages at each stop.
      const n = p.toc.length;
      const stops = [];
      // 15%, 60%, 25%, 70%, 35%, 80%, ... of the way through the contents
      for (let i = 0; i < JUMPS; i++) stops.push(p.toc[Math.min(n - 1, Math.floor(((i % 2 ? 0.6 : 0.15) + 0.1 * Math.floor(i / 2)) * n))]);
      for (const target of stops) {
        await page.evaluate((t) => window.__readerPerf.go(t), target);
        await settle();
        await dwell();
        await turn();
        await turn();
      }
    } else if (scenario === "search") {
      await open(p.first);
      await reset();
      const hits = await page.evaluate((q) => window.__readerPerf.search(q), SEARCH);
      await page.evaluate(() => window.__readerPerf.reset());
      requests.length = 0;
      const picks = hits.length ? Array.from({ length: Math.min(JUMPS, hits.length) }, (_, i) => Math.floor((i * hits.length) / Math.min(JUMPS, hits.length))) : [];
      for (const i of picks) {
        await page.evaluate((i) => window.__readerPerf.goHit(i), i);
        await settle();
        await dwell();
      }
      if (!picks.length) console.warn(`  no hits for "${SEARCH}" in ${book.title}`);
    }
    await page.waitForTimeout(500);
    const s = await page.evaluate(() => window.__readerPerf.summary());
    return { book: book.title, format: book.format, profile, policy, scenario, dwell: DWELL, summary: s, since, requests: [...requests] };
  } finally {
    await ctx.close();
  }
}

const dwellOf = (r) => r.dwell ?? 800;

function storageShare(requests) {
  const timed = requests.filter((r) => r.storage !== null && r.e2e > 0);
  if (!timed.length) return { n: 0, share: null, medianShare: null, storageMs: null, maxTtfb: null };
  const st = timed.reduce((a, r) => a + r.storage, 0);
  const e2e = timed.reduce((a, r) => a + r.e2e, 0);
  return { n: timed.length, share: (100 * st) / e2e, medianShare: median(timed.map((r) => (100 * r.storage) / r.e2e)), storageMs: median(timed.map((r) => r.storage)), maxTtfb: Math.max(...timed.map((r) => r.ttfb ?? 0)), e2eMs: median(timed.map((r) => r.e2e)) };
}

function table(results) {
  const rows = [
    "| Book | Network | Policy | Scenario | Moves | Wait to first picture, median / p90 (ms) | Wait to page drawn, median / p90 / max (ms) | Waits >100 ms | Fetched (MB) | Wasted (MB) | Requests | Storage share of request time, total / median | Storage read median, slowest first byte (ms) |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const r of results) {
    const s = r.summary;
    const kind = r.scenario.startsWith("open") ? "open" : r.scenario === "turns" ? "turn" : "jump";
    const k = s[kind];
    const ss = storageShare(r.requests);
    const vis = r.since ? `${fmt(r.since.visible)} (since load)` : `${fmt(k.visibleMedian)} / ${fmt(k.visibleP90)}`;
    const drawn = r.since ? `${fmt(r.since.drawn)} (since load)` : `${fmt(k.drawnMedian)} / ${fmt(k.drawnP90)} / ${fmt(k.drawnMax)}`;
    const share = ss.n ? `${ss.share.toFixed(1)}% / ${ss.medianShare.toFixed(1)}% (${ss.n} req)` : "– (no Server-Timing)";
    rows.push(`| ${r.book} | ${r.profile} | ${r.policy} | ${r.scenario}${r.scenario.startsWith("open") || dwellOf(r) === 800 ? "" : ` (${dwellOf(r)} ms dwell)`}${r.run > 1 ? ` #${r.run}` : ""} | ${k.count} | ${vis} | ${drawn} | ${k.visibleWaits} | ${mb(s.bytes.fetched)} | ${mb(s.bytes.wasted)} | ${s.bytes.requests} | ${share} | ${ss.n ? `${ss.storageMs.toFixed(1)}, ${ss.maxTtfb.toFixed(1)}` : "–"} |`);
  }
  return rows.join("\n");
}

/** #75's rule, per book, network and scenario: keep a policy if it cuts the median wait by >=30% or removes visible waits, without more than doubling wasted bytes. */
function verdicts(results) {
  const out = [];
  for (const r of results.filter((x) => x.policy === "direction" && (x.run ?? 1) === 1)) {
    const base = results.find((x) => x.policy === "fixed" && x.book === r.book && x.profile === r.profile && x.scenario === r.scenario && dwellOf(x) === dwellOf(r) && (x.run ?? 1) === 1);
    if (!base || r.scenario.startsWith("open")) continue;
    const kind = r.scenario === "turns" ? "turn" : "jump";
    const a = base.summary[kind];
    const b = r.summary[kind];
    const cut = a.drawnMedian ? (100 * (a.drawnMedian - b.drawnMedian)) / a.drawnMedian : 0;
    const removed = a.visibleWaits > 0 && b.visibleWaits === 0;
    const wasteA = base.summary.bytes.wasted;
    const wasteB = r.summary.bytes.wasted;
    const wasteOk = wasteB <= 2 * Math.max(wasteA, 1);
    const keep = (cut >= 30 || removed) && wasteOk;
    out.push(`- ${r.book}, ${r.profile}, ${r.scenario}${dwellOf(r) === 800 ? "" : ` (${dwellOf(r)} ms dwell)`}: median wait ${fmt(a.drawnMedian)} → ${fmt(b.drawnMedian)} ms (${cut >= 0 ? "-" : "+"}${Math.abs(cut).toFixed(0)}%), visible waits ${a.visibleWaits} → ${b.visibleWaits}, wasted ${mb(wasteA)} → ${mb(wasteB)} MB: **${keep ? "passes" : "does not pass"}** the bar`);
  }
  return out.join("\n");
}

if (REPORT) {
  const results = REPORT.flatMap((f) => JSON.parse(fs.readFileSync(f, "utf8")));
  console.log(table(results));
  const v = verdicts(results);
  if (v) console.log(`\n### #75: direction-aware vs fixed look-ahead\n\n${v}`);
  process.exit(0);
}

const browser = await chromium.launch({ headless: !env("PERF_HEADED", "") });
const results = [];
try {
  const { cookies, books } = await signIn(browser);
  for (let run = 1; run <= REPEAT; run++)
    for (const book of books)
      for (const profile of PROFILES)
        for (const policy of POLICIES)
          for (const scenario of SCENARIOS) {
            process.stderr.write(`${book.title} · ${profile} · ${policy} · ${scenario}${REPEAT > 1 ? ` · run ${run}` : ""}\n`);
            try {
              results.push({ ...(await runOne(browser, cookies, book, profile, policy, scenario)), run });
            } catch (e) {
              console.error(`  failed: ${e.message.split("\n")[0]}`);
            }
          }
} finally {
  await browser.close();
}
if (env("PERF_OUT", "")) fs.writeFileSync(env("PERF_OUT"), JSON.stringify(results, null, 2));
console.log(`\n### Results (${new Date().toISOString().slice(0, 16)}Z, ${BASE.replace(/^(https?:\/\/)[^/]+/, "$1<host>")})\n`);
console.log(table(results));
const v = verdicts(results);
if (v) console.log(`\n### #75: direction-aware vs fixed look-ahead\n\n${v}`);
