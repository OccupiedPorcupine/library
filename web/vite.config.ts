import react from "@vitejs/plugin-react";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";

/**
 * pdf.js decodes JPEG 2000, JBIG2 and CCITT images with wasm modules, which it fetches by fixed names from the
 * `wasmUrl` folder (#114). This puts them in a folder under /assets/ named after their content, so each
 * version gets a new path (cached for good, like every other built file, and listed for the service worker)
 * and the folder is exported as `virtual:pdfjs-wasm`. Only fetched when a PDF has such an image.
 * The *_nowasm_fallback.js files and qcms (ICC colour, only used when the worker fetches for itself) are left out.
 * So is pdf.js 6's optional renderer worker (pdf.renderer.mjs, #119): `GlobalWorkerOptions.rendererSrc` is
 * never set, so pages are drawn on the main thread as before.
 */
const pdfjsWasm = (): Plugin => {
  const src = path.join(path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json")), "wasm");
  const files = ["openjpeg.wasm", "jbig2.wasm"];
  const hash = createHash("sha256");
  for (const f of files) hash.update(fs.readFileSync(path.join(src, f)));
  const dir = `assets/pdfjs-wasm-${hash.digest("hex").slice(0, 10)}/`;
  const id = "virtual:pdfjs-wasm";
  let base = "/";
  let build = false;
  return {
    name: "pdfjs-wasm",
    configResolved(c) {
      base = c.base;
      build = c.command === "build";
    },
    resolveId: (s) => (s === id ? `\0${id}` : undefined),
    load: (s) => (s === `\0${id}` ? `export const wasmUrl = ${JSON.stringify(base + dir)};\nexport const wasmFiles = ${JSON.stringify(files)};` : undefined),
    buildStart() {
      if (build) for (const f of files) this.emitFile({ type: "asset", fileName: dir + f, source: fs.readFileSync(path.join(src, f)) });
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const name = req.url?.startsWith(base + dir) && req.url.slice((base + dir).length);
        if (!name || !files.includes(name)) return next();
        res.setHeader("Content-Type", "application/wasm");
        fs.createReadStream(path.join(src, name)).pipe(res);
      });
    },
  };
};

/** Lists every built file under /assets/ so the service worker can store the whole app, including the lazily loaded reader code, for offline use (#13). */
const assetList = (): Plugin => ({
  name: "asset-list",
  generateBundle(_, bundle) {
    const files = Object.keys(bundle).filter((f) => f.startsWith("assets/")).map((f) => `/${f}`);
    this.emitFile({ type: "asset", fileName: "asset-manifest.json", source: JSON.stringify(files) });
  },
});

export default defineConfig({
  plugins: [react(), pdfjsWasm(), assetList()],
  server: {
    port: 5173,
    proxy: { "/api": "http://localhost:8080" },
  },
  build: { target: "es2022", cssCodeSplit: true },
});
