import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildApp } from "../src/app.js";
import { inlineScriptHashes } from "../src/security.js";
import { signIn, testConfig } from "./helpers.js";

const THEME_SCRIPT = `try { document.documentElement.dataset.theme = "dark"; } catch (e) {}`;

/** A config with a tiny built web app: a page with one inline script and one module script. */
function withWebDist() {
  const config = testConfig();
  config.webDist = path.join(config.dataDir, "web");
  fs.mkdirSync(path.join(config.webDist, "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(config.webDist, "index.html"),
    `<!doctype html><html><head><script>${THEME_SCRIPT}</script><script type="module" crossorigin src="/assets/index-abc.js"></script></head><body></body></html>`,
  );
  fs.writeFileSync(path.join(config.webDist, "assets", "index-abc.js"), "console.log(1)");
  return config;
}

test("inline script hashes cover only scripts without src", () => {
  const hashes = inlineScriptHashes(`<script>a()</script><script type="module" src="/x.js"></script><script nonce="n">b()</script>`);
  const h = (s: string) => `'sha256-${crypto.createHash("sha256").update(s).digest("base64")}'`;
  assert.deepEqual(hashes, [h("a()"), h("b()")]);
});

test("the page gets a CSP that blocks inline and blob: scripts but allows its own theme script", async () => {
  const { app } = await buildApp(withWebDist(), { logger: false, background: false });
  try {
    for (const url of ["/", "/book/some-id"]) {
      const res = await app.inject({ url });
      assert.equal(res.statusCode, 200, url);
      const csp = String(res.headers["content-security-policy"]);
      const scriptSrc = csp.split("; ").find((d) => d.startsWith("script-src "))!;
      const hash = `'sha256-${crypto.createHash("sha256").update(THEME_SCRIPT).digest("base64")}'`;
      assert.equal(scriptSrc, `script-src 'self' ${hash}`, url);
      assert.doesNotMatch(scriptSrc, /unsafe-inline|unsafe-eval|blob:|data:/);
      assert.match(csp, /frame-ancestors 'self'/, "WebKit applies it to the blob: chapter frames too");
      assert.match(csp, /object-src 'none'/);
      assert.match(csp, /frame-src 'self' blob:/, "foliate renders chapters in blob: iframes");
      assert.equal(res.headers["x-frame-options"], "SAMEORIGIN");
      assert.equal(res.headers["x-content-type-options"], "nosniff");
    }
    // Built scripts are not documents: no page CSP (pdf.js's worker runs under its own response's policy).
    const asset = await app.inject({ url: "/assets/index-abc.js" });
    assert.equal(asset.statusCode, 200);
    assert.equal(asset.headers["content-security-policy"], undefined);
    assert.equal(asset.headers["x-content-type-options"], "nosniff");
  } finally {
    await app.close();
  }
});

test("pdf.js's worker and wasm decoders (#114) get no page CSP, so wasm compiles in the worker without loosening the page's policy", async () => {
  const config = withWebDist();
  const assets = path.join(config.webDist, "assets");
  fs.writeFileSync(path.join(assets, "pdf.worker.min-abc.mjs"), "self.onmessage = () => {};");
  fs.mkdirSync(path.join(assets, "pdfjs-wasm-abc"));
  fs.writeFileSync(path.join(assets, "pdfjs-wasm-abc", "openjpeg.wasm"), Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
  const { app } = await buildApp(config, { logger: false, background: false });
  try {
    // A dedicated worker runs under the CSP of its own script's response, not the page's: none here, so the worker may
    // compile the JPEG 2000 / JBIG2 decoders. If built files ever get a CSP, the worker's needs 'wasm-unsafe-eval'.
    const worker = await app.inject({ url: "/assets/pdf.worker.min-abc.mjs" });
    assert.equal(worker.statusCode, 200);
    assert.match(String(worker.headers["content-type"]), /javascript/);
    assert.equal(worker.headers["content-security-policy"], undefined);
    // The decoders: fetched by the page (connect-src 'self'), cached for good like every built file.
    const wasm = await app.inject({ url: "/assets/pdfjs-wasm-abc/openjpeg.wasm" });
    assert.equal(wasm.statusCode, 200);
    assert.equal(wasm.headers["content-type"], "application/wasm");
    assert.equal(wasm.headers["cache-control"], "public, max-age=31536000, immutable");
    assert.equal(wasm.headers["content-security-policy"], undefined);
    // ...and the page itself still may not compile wasm or eval anything.
    const page = String((await app.inject({ url: "/" })).headers["content-security-policy"]);
    assert.doesNotMatch(page, /wasm-unsafe-eval|unsafe-eval/);
    assert.match(page, /connect-src 'self'/);
  } finally {
    await app.close();
  }
});

test("API responses, files included, carry a sandboxing CSP and no HSTS over plain HTTP", async () => {
  const { app } = await buildApp(testConfig(), { logger: false, background: false });
  try {
    await signIn(app);
    for (const url of ["/api/library", "/api/health", "/api/books/missing/file"]) {
      const res = await app.inject({ url });
      assert.equal(res.headers["content-security-policy"], "default-src 'none'; frame-ancestors 'none'; sandbox", url);
      assert.equal(res.headers["strict-transport-security"], undefined, url);
    }
    const https = await app.inject({ url: "/api/health", headers: { "x-forwarded-proto": "https" } });
    assert.equal(https.headers["strict-transport-security"], "max-age=31536000");
  } finally {
    await app.close();
  }
});

test("no response reflects an Origin back as CORS", async () => {
  const { app } = await buildApp(testConfig(), { logger: false, background: false });
  try {
    await signIn(app);
    const origin = "https://evil.example";
    const get = await app.inject({ url: "/api/library", headers: { origin } });
    const preflight = await app.inject({ method: "OPTIONS", url: "/api/library", headers: { origin, "access-control-request-method": "DELETE" } });
    for (const res of [get, preflight]) {
      assert.equal(res.headers["access-control-allow-origin"], undefined);
      assert.equal(res.headers["access-control-allow-credentials"], undefined);
    }
  } finally {
    await app.close();
  }
});

test("changes from another site, sibling subdomains included, are refused; reads and same-origin writes work", async () => {
  const { app } = await buildApp(testConfig(), { logger: false, background: false });
  try {
    await signIn(app);
    for (const site of ["cross-site", "same-site"]) {
      const res = await app.inject({ method: "POST", url: "/api/auth/logout-all", headers: { "sec-fetch-site": site } });
      assert.equal(res.statusCode, 403, site);
      assert.equal(res.headers["set-cookie"], undefined, site);
      const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "owner", password: "x" }, headers: { "sec-fetch-site": site } });
      assert.equal(login.statusCode, 403, `login from ${site}`);
    }
    assert.equal((await app.inject({ url: "/api/library", headers: { "sec-fetch-site": "cross-site" } })).statusCode, 200, "still signed in; GETs are fine");
    const shelf = await app.inject({ method: "POST", url: "/api/shelves", payload: { name: "Mine" }, headers: { "sec-fetch-site": "same-origin" } });
    assert.equal(shelf.statusCode, 201);
    const noHeader = await app.inject({ method: "POST", url: "/api/shelves", payload: { name: "Scripts" } });
    assert.equal(noHeader.statusCode, 201, "curl and older browsers send no Sec-Fetch-Site");
  } finally {
    await app.close();
  }
});

test("routes added since (#112 conversion, #113 Server-Timing) keep their own headers and the write guard", async () => {
  const config = testConfig();
  config.storageTiming = { header: true, log: false };
  const { app } = await buildApp(config, { logger: false, background: false });
  try {
    await signIn(app);
    const upload = await app.inject({
      method: "POST",
      url: "/api/books",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      payload: `--x\r\nContent-Disposition: form-data; name="file"; filename="notes.txt"\r\nContent-Type: text/plain\r\n\r\nHello there, this is a book.\r\n--x--\r\n`,
    });
    const id = upload.json().results[0].book.id as string;
    assert.equal((await app.inject({ url: "/api/convert" })).headers["cache-control"], "private, no-store");
    const original = await app.inject({ url: `/api/books/${id}/original` });
    assert.equal(original.headers["cache-control"], "private, no-cache", "a route's own Cache-Control wins");
    assert.match(String(original.headers["server-timing"]), /storage[-a-z]*;dur=/, "Server-Timing survives the security headers");
    assert.equal(original.headers["content-security-policy"], "default-src 'none'; frame-ancestors 'none'; sandbox");
    const file = await app.inject({ url: `/api/books/${id}/file` });
    assert.match(String(file.headers["server-timing"]), /storage[-a-z]*;dur=/);
    assert.equal(file.headers["cache-control"], "private, max-age=31536000, immutable");
    // Asking for a conversion is a write: refused from another site, never by the guard from this one.
    const cross = await app.inject({ method: "POST", url: `/api/books/${id}/convert`, headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(cross.statusCode, 403);
    assert.equal(cross.json().error, "Cross-site request refused");
    const same = await app.inject({ method: "POST", url: `/api/books/${id}/convert`, headers: { "sec-fetch-site": "same-origin" } });
    assert.notEqual(same.json().error, "Cross-site request refused", `same-origin: ${same.statusCode} ${same.body}`);
  } finally {
    await app.close();
  }
});

test("every API response is private: JSON and errors are never stored, files only by the browser", async () => {
  const { app } = await buildApp(testConfig(), { logger: false, background: false });
  try {
    const anonymous = await app.inject({ url: "/api/library" });
    assert.equal(anonymous.statusCode, 401);
    assert.equal(anonymous.headers["cache-control"], "no-store");
    await signIn(app);
    const upload = await app.inject({
      method: "POST",
      url: "/api/books",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      payload: `--x\r\nContent-Disposition: form-data; name="file"; filename="notes.txt"\r\nContent-Type: text/plain\r\n\r\nHello there, this is a book.\r\n--x--\r\n`,
    });
    const id = upload.json().results[0].book.id as string;
    for (const url of ["/api/library", "/api/health", "/api/auth/status", `/api/books/${id}`, "/api/books/missing", "/api/nope", "/api/notes/export"]) {
      const cc = String((await app.inject({ url })).headers["cache-control"]);
      assert.ok(cc === "private, no-store" || cc === "no-store", `${url}: ${cc}`);
    }
    const file = await app.inject({ url: `/api/books/${id}/file` });
    assert.equal(file.statusCode, 200);
    assert.equal(file.headers["cache-control"], "private, max-age=31536000, immutable");
    assert.equal(file.headers["x-content-type-options"], "nosniff");
  } finally {
    await app.close();
  }
});
