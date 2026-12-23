/**
 * The conversion fallback (#15), with fake converters so CI needs no Calibre: a stub sidecar (an HTTP
 * server) and a stub ebook-convert (a small script).
 */
import JSZip from "jszip";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { buildApp } from "../src/app.js";
import type { Config } from "../src/config.js";
import { ConvertError, LocalConverter, serial, SidecarConverter, type Converter } from "../src/convert/converter.js";
import { openDb } from "../src/db.js";
import { detectFormat } from "../src/formats/index.js";
import { BookJobs } from "../src/jobs.js";
import { mobi } from "./ebookFixtures.js";
import { signIn, testConfig } from "./helpers.js";

type Built = Awaited<ReturnType<typeof buildApp>>;
type Mode = "ok" | "fail" | "hang" | "huge" | "junk";

const LIMITS = { timeoutMs: 5000, maxInputBytes: 1024 * 1024, maxOutputBytes: 1024 * 1024 };

/** What the fake Calibre "makes": a small EPUB with a contents list. */
async function convertedEpub(): Promise<Buffer> {
  const z = new JSZip();
  z.file("mimetype", "application/epub+zip", { compression: "STORE" });
  z.file("META-INF/container.xml", `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  z.file(
    "content.opf",
    `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Converted</dc:title><dc:identifier id="id">x</dc:identifier></metadata>
     <manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/></manifest><spine toc="ncx"><itemref idref="c1"/></spine></package>`,
  );
  z.file(
    "toc.ncx",
    `<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap><navPoint id="n1" playOrder="1"><navLabel><text>Chapter One</text></navLabel><content src="ch1.xhtml"/></navPoint></navMap></ncx>`,
  );
  z.file("ch1.xhtml", `<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Chapter One</h1><p>Hello from the converter.</p></body></html>`);
  return z.generateAsync({ type: "nodebuffer" });
}

/** A fake converter sidecar speaking the same protocol as converter/server.py. */
async function stubSidecar() {
  const out = await convertedEpub();
  const state = { mode: "ok" as Mode, calls: [] as { from: string; size: number }[], active: 0, maxActive: 0 };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://stub");
      if (req.method !== "POST" || url.pathname !== "/convert") return void res.writeHead(404).end();
      state.calls.push({ from: url.searchParams.get("from") ?? "", size: Buffer.concat(chunks).length });
      state.active++;
      state.maxActive = Math.max(state.maxActive, state.active);
      const finish = (status: number, body: Buffer | string, type = "application/json") => {
        state.active--;
        res.writeHead(status, { "content-type": type }).end(body);
      };
      setTimeout(() => {
        if (state.mode === "ok") finish(200, out, "application/epub+zip");
        else if (state.mode === "fail") finish(422, JSON.stringify({ error: "Conversion error: no text in this DJVU" }));
        else if (state.mode === "huge") finish(200, Buffer.concat([out, Buffer.alloc(2 * 1024 * 1024)]), "application/epub+zip");
        else if (state.mode === "junk") finish(200, "<html>not an epub</html>", "text/html");
        // "hang": never answers
      }, 20);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    out,
    state,
    close: () => (server.closeAllConnections(), new Promise((r) => server.close(r))),
  };
}

/** Builds the app and closes it when the test ends, passed or not. */
async function open(t: TestContext, cfg: Config, opts: { background?: boolean } = {}): Promise<Built> {
  const b = await buildApp(cfg, { logger: false, ...opts });
  t.after(() => b.app.close());
  await signIn(b.app);
  return b;
}

async function sidecar(t: TestContext) {
  const side = await stubSidecar();
  t.after(() => side.close());
  return side;
}

function config(patch: Partial<Config["converter"]> = {}): Config {
  const c = testConfig();
  return { ...c, converter: { ...c.converter, ...patch } };
}

async function upload(b: Built, name: string, data: Buffer) {
  const boundary = "----converttest";
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return b.app.inject({
    method: "POST",
    url: "/api/books",
    payload: Buffer.concat([head, data, tail]),
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  });
}

/** A Word file is a zip; the comment keeps each one a different book. */
async function docx(tag = "a"): Promise<Buffer> {
  const z = new JSZip();
  z.file("[Content_Types].xml", "<Types/>");
  z.file("word/document.xml", "<w:document/>");
  return z.generateAsync({ type: "nodebuffer", comment: tag });
}

/** Waits until the book's conversion is no longer queued or running. */
async function settled(b: Built, id: string) {
  const end = Date.now() + 8000;
  for (;;) {
    const s = (await b.app.inject({ url: `/api/books/${id}/conversion` })).json();
    if (s.state !== "queued" && s.state !== "converting") return s;
    if (Date.now() > end) throw new Error(`conversion still ${s.state}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const bookRow = (b: Built, id: string) => b.db.prepare("SELECT * FROM books WHERE id = ?").get(id) as Record<string, unknown>;

test("detects the formats only the converter reads, and a .docx is no longer taken for a comic", async (t) => {
  assert.equal(detectFormat("a.docx", await docx()), "docx");
  assert.equal(detectFormat("a.cbz", await docx()), "cbz");
  assert.equal(detectFormat("notes.txt", Buffer.from("{\\rtf1\\ansi hello}")), "rtf");
  assert.equal(detectFormat("x.bin", Buffer.from("AT&TFORM\0\0\0\0DJVU")), "djvu");
  assert.equal(detectFormat("x.lit", Buffer.from("ITOLITLS")), "lit");
  assert.equal(detectFormat("x.chm", Buffer.from("ITSF\x03\0\0\0")), "chm");
  assert.equal(detectFormat("x.pdb", Buffer.alloc(80)), "pdb");
});

test("no converter: conversion is reported off, DOCX is refused, scans leave it alone", async (t) => {
  const cfg = config();
  const b = await open(t, cfg, { background: false });
  assert.deepEqual((await b.app.inject({ url: "/api/convert" })).json(), { available: false, kind: null, onImport: false, formats: [] });
  const up = await upload(b, "Report.docx", await docx());
  assert.equal(up.statusCode, 415);
  assert.match(up.json().error, /converter/);
  // A MOBI still imports, but can't be converted.
  const id = (await upload(b, "Old.mobi", mobi({ name: "Old" }))).json().results[0].book.id;
  const c = await b.app.inject({ method: "POST", url: `/api/books/${id}/convert` });
  assert.equal(c.statusCode, 503);
  assert.equal((await b.app.inject({ url: `/api/books/${id}/conversion` })).json().canConvert, false);
  fs.writeFileSync(path.join(cfg.storage.localPath, "Dropped.docx"), await docx("dropped"));
  const scan = (await b.app.inject({ method: "POST", url: "/api/library/scan" })).json();
  assert.equal(scan.imported, 0);
});

test("sidecar: a DOCX is converted on import and read as EPUB; the original stays, duplicates use its hash, deleting cleans up", async (t) => {
  const side = await sidecar(t);
  const cfg = config({ url: side.url });
  const b = await open(t, cfg);
  const info = (await b.app.inject({ url: "/api/convert" })).json();
  assert.equal(info.available, true);
  assert.equal(info.kind, "sidecar");
  assert.ok(info.formats.includes("docx") && info.formats.includes("mobi"));

  const original = await docx("import");
  const up = await upload(b, "Quarterly Report.docx", original);
  assert.equal(up.statusCode, 200, up.body);
  const id = up.json().results[0].book.id as string;
  assert.equal(up.json().results[0].book.format, "docx");
  // Marked as waiting at once, so the web app shows "converting" rather than a Convert button.
  assert.notEqual((await b.app.inject({ url: `/api/books/${id}/conversion` })).json().state, "none");

  const s = await settled(b, id);
  assert.equal(s.state, "done", JSON.stringify(s));
  assert.deepEqual(side.state.calls, [{ from: "docx", size: original.length }]);

  const detail = (await b.app.inject({ url: `/api/books/${id}` })).json();
  assert.equal(detail.format, "epub");
  assert.equal(detail.convertedFrom, "docx");
  assert.equal(detail.fileName, "Quarterly Report.epub");
  assert.ok(detail.convertedAt);
  assert.deepEqual(detail.toc, [{ title: "Chapter One", level: 0, href: "ch1.xhtml" }]);

  // The reader's file route serves the converted copy (with its own ETag), the chapter route reads it.
  const file = await b.app.inject({ url: `/api/books/${id}/file` });
  assert.equal(file.statusCode, 200);
  assert.equal(file.headers["content-type"], "application/epub+zip");
  assert.ok(file.rawPayload.equals(side.out));
  assert.equal(file.headers.etag, detail.fileEtag);
  const range = await b.app.inject({ url: `/api/books/${id}/file`, headers: { range: "bytes=0-3" } });
  assert.equal(range.statusCode, 206);
  assert.equal(range.rawPayload.toString("latin1"), "PK\x03\x04");
  const entries = (await b.app.inject({ url: `/api/books/${id}/entries` })).json();
  assert.ok(entries.entries.some((e: { name: string }) => e.name === "ch1.xhtml"));
  const chapter = await b.app.inject({ url: `/api/books/${id}/entry/ch1.xhtml` });
  assert.match(chapter.body, /Hello from the converter/);

  // The original is untouched and can still be downloaded.
  const orig = await b.app.inject({ url: `/api/books/${id}/original` });
  assert.equal(orig.statusCode, 200);
  assert.ok(orig.rawPayload.equals(original));
  const row = bookRow(b, id);
  assert.equal(row.format, "docx");
  assert.ok(fs.readFileSync(path.join(cfg.storage.localPath, String(row.file_key))).equals(original));
  const convertedPath = path.join(cfg.storage.localPath, "converted", `${id}.epub`);
  assert.ok(fs.existsSync(convertedPath));

  // Duplicates are still found by the original's hash, and a scan doesn't import the converted copy.
  assert.equal((await upload(b, "Again.docx", original)).json().results[0].duplicate, true);
  assert.equal((await b.app.inject({ method: "POST", url: "/api/library/scan" })).json().imported, 0);
  assert.equal(side.state.calls.length, 1);

  assert.equal((await b.app.inject({ method: "DELETE", url: `/api/books/${id}` })).statusCode, 204);
  assert.equal(fs.existsSync(convertedPath), false);
});

test("one click: a MOBI converts on request and starts afresh; the original's position and highlights are kept", async (t) => {
  const side = await sidecar(t);
  const b = await open(t, config({ url: side.url }), { background: false });
  const id = (await upload(b, "Old.mobi", mobi({ name: "Old" }))).json().results[0].book.id as string;
  const before = new Date(Date.now() - 1000).toISOString();
  await b.app.inject({ method: "PUT", url: `/api/books/${id}/progress`, payload: { progress: 0.4, locator: "epubcfi(/6/8!/4/2)", at: before } });
  const note = (await b.app.inject({ method: "POST", url: `/api/books/${id}/annotations`, payload: { kind: "highlight", locator: "epubcfi(/6/8!/4/2,/1:0,/1:5)", text: "Hello" } })).json();
  // Not asked for: a MOBI is not converted by itself.
  assert.equal((await b.app.inject({ url: `/api/books/${id}/conversion` })).json().state, "none");

  const req = await b.app.inject({ method: "POST", url: `/api/books/${id}/convert` });
  assert.equal(req.statusCode, 202);
  assert.ok(["queued", "converting"].includes(req.json().state));
  // Asking twice doesn't convert twice.
  await b.app.inject({ method: "POST", url: `/api/books/${id}/convert` });
  assert.equal((await settled(b, id)).state, "done");
  assert.equal(side.state.calls.length, 1);
  assert.equal(side.state.calls[0]!.from, "mobi");

  const row = bookRow(b, id);
  assert.equal(row.locator, null);
  assert.equal(row.original_locator, "epubcfi(/6/8!/4/2)");
  assert.equal(row.original_progress, 0.4);
  assert.equal(row.progress, 0.4);
  // A position from before the conversion (another device, sent late) can't put a MOBI CFI on the EPUB.
  await b.app.inject({ method: "PUT", url: `/api/books/${id}/progress`, payload: { progress: 0.5, locator: "epubcfi(/6/10!/4/2)", at: before } });
  assert.equal(bookRow(b, id).locator, null);
  // The highlight is still there; it predates convertedAt, which tells the reader it belongs to the original.
  const detail = (await b.app.inject({ url: `/api/books/${id}` })).json();
  const notes = (await b.app.inject({ url: `/api/books/${id}/annotations` })).json();
  assert.deepEqual(notes.map((n: { id: string }) => n.id), [note.id]);
  assert.ok(notes[0].createdAt < detail.convertedAt);
  assert.equal(detail.format, "epub");
  assert.equal(detail.convertedFrom, "mobi");
});

test("a failed conversion is reported with Calibre's reason and can be tried again", async (t) => {
  const side = await sidecar(t);
  side.state.mode = "fail";
  const b = await open(t, config({ url: side.url }), { background: false });
  const id = (await upload(b, "Scan.mobi", mobi({ name: "Scan" }))).json().results[0].book.id as string;
  await b.app.inject({ method: "POST", url: `/api/books/${id}/convert` });
  const s = await settled(b, id);
  assert.equal(s.state, "failed");
  assert.match(s.error, /no text in this DJVU/);
  const detail = (await b.app.inject({ url: `/api/books/${id}` })).json();
  assert.equal(detail.format, "mobi");
  assert.equal(detail.convertState, "failed");

  side.state.mode = "ok";
  await b.app.inject({ method: "POST", url: `/api/books/${id}/convert` });
  assert.equal((await settled(b, id)).state, "done");
});

test("time limit, output cap, a reply that isn't an EPUB and an unreachable sidecar all fail cleanly", async (t) => {
  const side = await sidecar(t);
  const data = await docx("limits");

  side.state.mode = "hang";
  const slow = new SidecarConverter(side.url, { ...LIMITS, timeoutMs: 200 });
  await assert.rejects(slow.convert({ data, from: "docx" }), (e: ConvertError) => e.code === "timeout" && /longer than/.test(e.message));

  side.state.mode = "huge";
  await assert.rejects(new SidecarConverter(side.url, LIMITS).convert({ data, from: "docx" }), (e: ConvertError) => e.code === "too-large");

  side.state.mode = "junk";
  await assert.rejects(new SidecarConverter(side.url, LIMITS).convert({ data, from: "docx" }), (e: ConvertError) => /didn't return an EPUB/.test(e.message));

  // Too big to send: refused before anything is sent.
  const calls = side.state.calls.length;
  await assert.rejects(new SidecarConverter(side.url, { ...LIMITS, maxInputBytes: 10 }).convert({ data, from: "docx" }), (e: ConvertError) => e.code === "too-large");
  assert.equal(side.state.calls.length, calls);
  await side.close();

  await assert.rejects(new SidecarConverter(side.url, LIMITS).convert({ data, from: "docx" }), (e: ConvertError) => e.code === "unreachable");
});

test("a conversion over the time limit marks the book failed, and shutting down mid-conversion leaves it queued", async (t) => {
  const side = await sidecar(t);
  side.state.mode = "hang";
  const b = await open(t, config({ url: side.url, timeoutMs: 300 }), { background: false });
  const id = (await upload(b, "Slow.docx", await docx("slow"))).json().results[0].book.id as string;
  await b.app.inject({ method: "POST", url: `/api/books/${id}/convert` });
  const s = await settled(b, id);
  assert.equal(s.state, "failed");
  assert.match(s.error, /longer than/);

  // Now with a long limit, and the server closing while it waits.
  const cfg = config({ url: side.url, timeoutMs: 60_000 });
  const b2 = await open(t, cfg, { background: false });
  const id2 = (await upload(b2, "Slow.docx", await docx("slow2"))).json().results[0].book.id as string;
  await b2.app.inject({ method: "POST", url: `/api/books/${id2}/convert` });
  for (let i = 0; i < 100 && bookRow(b2, id2).convert_state !== "converting"; i++) await new Promise((r) => setTimeout(r, 20));
  const started = Date.now();
  await b2.app.close();
  assert.ok(Date.now() - started < 5000);
  // Asked for again at the next start.
  const db = openDb(cfg.dbPath);
  assert.equal((db.prepare("SELECT convert_state FROM books WHERE id = ?").get(id2) as { convert_state: string }).convert_state, "queued");
  db.close();
});

test("local ebook-convert: success, Calibre's error, time limit and a missing program", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "library-stub-convert-"));
  const epubFile = path.join(dir, "out.epub");
  fs.writeFileSync(epubFile, await convertedEpub());
  const script = path.join(dir, "ebook-convert");
  // A stand-in for Calibre: what it does depends on what the input says.
  fs.writeFileSync(
    script,
    `#!/usr/bin/env node
const fs = require("node:fs");
const [input, output, ...rest] = process.argv.slice(2);
const text = fs.readFileSync(input, "utf8");
if (!rest.includes("--no-default-epub-cover")) { console.error("missing flag"); process.exit(2); }
if (text.startsWith("FAIL")) { console.log("Converting..."); console.error("  raise ValueError('No text layer')\\nValueError: No text layer found in this DJVU file"); process.exit(1); }
if (text.startsWith("HANG")) setInterval(() => {}, 1000);
else fs.copyFileSync(${JSON.stringify(epubFile)}, output);
`,
  );
  fs.chmodSync(script, 0o755);
  const local = new LocalConverter(script, LIMITS);
  const out = await local.convert({ data: Buffer.from("{\\rtf1 hello}"), from: "rtf" });
  assert.ok(out.equals(fs.readFileSync(epubFile)));
  await assert.rejects(local.convert({ data: Buffer.from("FAIL"), from: "djvu" }), (e: ConvertError) => e.code === "failed" && e.message === "No text layer found in this DJVU file");
  const t0 = Date.now();
  await assert.rejects(new LocalConverter(script, { ...LIMITS, timeoutMs: 300 }).convert({ data: Buffer.from("HANG"), from: "rtf" }), (e: ConvertError) => e.code === "timeout");
  assert.ok(Date.now() - t0 < 3000);
  await assert.rejects(new LocalConverter(path.join(dir, "nope"), LIMITS).convert({ data: Buffer.from("x"), from: "rtf" }), (e: ConvertError) => e.code === "unreachable");
  await assert.rejects(new LocalConverter(script, { ...LIMITS, maxOutputBytes: 100 }).convert({ data: Buffer.from("x"), from: "rtf" }), (e: ConvertError) => e.code === "too-large");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("only one conversion runs at a time", async (t) => {
  let active = 0;
  let most = 0;
  const slow: Converter = {
    kind: "local",
    async convert() {
      active++;
      most = Math.max(most, active);
      await new Promise((r) => setTimeout(r, 30));
      active--;
      return Buffer.from("x");
    },
  };
  const one = serial(slow);
  const failing = serial({ kind: "local", convert: async () => Promise.reject(new ConvertError("failed", "no")) });
  await Promise.all([one.convert({ data: Buffer.alloc(1), from: "rtf" }), one.convert({ data: Buffer.alloc(1), from: "rtf" }), one.convert({ data: Buffer.alloc(1), from: "rtf" })]);
  assert.equal(most, 1);
  // A failure doesn't block the next one.
  await assert.rejects(failing.convert({ data: Buffer.alloc(1), from: "rtf" }));
  await assert.rejects(failing.convert({ data: Buffer.alloc(1), from: "rtf" }));
});

test("the job queue takes a waiting book first when asked", async (t) => {
  const b = await buildApp(testConfig(), { logger: false, background: false });
  t.after(() => b.app.close());
  const order: string[] = [];
  const jobs = new BookJobs(b.db, b.storage, [{ name: "t", version: 1, run: async (ctx) => (order.push(ctx.book.id), { status: "done" }) }], { gapMs: 0 });
  for (const id of ["a", "b", "c"]) {
    b.db.prepare("INSERT INTO books (id, title, format, file_key, file_name, file_size, file_hash, spine_color) VALUES (?, ?, 'epub', ?, 'x', 1, ?, '#000')").run(id, id, `k${id}`, `h${id}`);
  }
  jobs.enqueue("a");
  jobs.enqueue("b");
  jobs.enqueue("c", true);
  await jobs.idle();
  // "a" had already started when "c" jumped the queue.
  assert.deepEqual(order, ["a", "c", "b"]);
});

test("scan: with a converter, a DOCX copied into storage is imported and converted", async (t) => {
  const side = await sidecar(t);
  const cfg = config({ url: side.url });
  const b = await open(t, cfg);
  fs.mkdirSync(cfg.storage.localPath, { recursive: true });
  fs.writeFileSync(path.join(cfg.storage.localPath, "Notes.rtf"), "{\\rtf1\\ansi Some notes}");
  const scan = (await b.app.inject({ method: "POST", url: "/api/library/scan" })).json();
  assert.equal(scan.imported, 1);
  const id = (b.db.prepare("SELECT id FROM books").get() as { id: string }).id;
  assert.equal((await settled(b, id)).state, "done");
  assert.equal(side.state.calls[0]!.from, "rtf");
  // The converted copy, now in storage, is not picked up as another book.
  assert.equal((await b.app.inject({ method: "POST", url: "/api/library/scan" })).json().imported, 0);
});

test("CONVERT_ON_IMPORT=false: a DOCX waits for a click", async (t) => {
  const side = await sidecar(t);
  const b = await open(t, config({ url: side.url, onImport: false }));
  const id = (await upload(b, "Later.docx", await docx("later"))).json().results[0].book.id as string;
  await new Promise((r) => setTimeout(r, 400));
  assert.equal((await b.app.inject({ url: `/api/books/${id}/conversion` })).json().state, "none");
  assert.equal(side.state.calls.length, 0);
  await b.app.inject({ method: "POST", url: `/api/books/${id}/convert` });
  assert.equal((await settled(b, id)).state, "done");
});

test("web: what belongs to the original once a book is read from its converted copy", async () => {
  const { fromOriginal, converting } = await import("../../web/src/lib/convert.ts");
  const at = "2026-05-01T12:00:00.000Z";
  assert.equal(fromOriginal(null, "2026-01-01T00:00:00Z"), false);
  assert.equal(fromOriginal(at, "2026-04-30T23:59:59Z"), true);
  assert.equal(fromOriginal(at, "2026-05-01T12:00:01Z"), false);
  assert.equal(fromOriginal(at, Date.parse("2026-04-01")), true);
  assert.equal(fromOriginal(at, null), false);
  assert.ok(converting("queued") && converting("converting") && !converting("failed") && !converting(null));
});

test("with storage timing on (#74), conversion and the converted copy's routes still work", async (t) => {
  const side = await sidecar(t);
  const cfg = { ...config({ url: side.url }), storageTiming: { header: true, log: false } };
  const b = await open(t, cfg, { background: false });
  const id = (await upload(b, "Timed.mobi", mobi({ name: "Timed" }))).json().results[0].book.id as string;
  await b.app.inject({ method: "POST", url: `/api/books/${id}/convert` });
  assert.equal((await settled(b, id)).state, "done");
  const file = await b.app.inject({ url: `/api/books/${id}/file`, headers: { range: "bytes=0-99" } });
  assert.equal(file.statusCode, 206);
  assert.ok(file.rawPayload.equals(side.out.subarray(0, 100)));
  assert.match(String(file.headers["server-timing"] ?? ""), /storage/);
  const chapter = await b.app.inject({ url: `/api/books/${id}/entry/ch1.xhtml` });
  assert.match(chapter.body, /Hello from the converter/);
});

