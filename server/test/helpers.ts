/** Shared test helpers (not a test file itself). */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import JSZip from "jszip";
import { parseTrustProxy, type Config } from "../src/config.js";

export function testConfig(): Config {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "library-test-"));
  return {
    port: 0,
    host: "127.0.0.1",
    dataDir: dir,
    dbPath: path.join(dir, "library.db"),
    webDist: path.join(dir, "no-web"),
    metadataOnline: false,
    googleBooksApiKey: undefined,
    openai: { apiKey: undefined, model: "test-model", baseUrl: "https://ai.test/v1" },
    aiAutoShelve: true,
    trustProxy: parseTrustProxy("1"),
    publicHostname: undefined,
    cfAccess: null,
    auth: { maxLoginFailures: 5, loginWindowMs: 15 * 60_000, sessionDays: 180 },
    previews: { dir: path.join(dir, "previews"), maxBytes: 64 * 1024 * 1024 },
    maxUploadBytes: 50 * 1024 * 1024,
    publicUrl: undefined,
    exportDir: undefined,
    storageTiming: { header: false, log: false },
    converter: { url: undefined, command: undefined, timeoutMs: 10_000, maxInputBytes: 20 * 1024 * 1024, maxOutputBytes: 20 * 1024 * 1024, onImport: true },
    scanIntervalMinutes: 0,
    autoSync: false,
    syncDelayMs: 50,
    scanSettleMs: 0,
    storage: { driver: "local", localPath: path.join(dir, "books"), s3: {} as Config["storage"]["s3"] },
  };
}

export const TEST_USER = { username: "owner", password: "correct horse battery" };

/** Creates the owner account and makes every later app.inject() call carry its session cookie. */
export async function signIn(app: FastifyInstance): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/auth/setup", payload: TEST_USER });
  if (res.statusCode !== 201) throw new Error(`setup failed: ${res.statusCode} ${res.body}`);
  const cookie = String(res.headers["set-cookie"]).split(";")[0]!;
  const inject = app.inject.bind(app) as (opts: unknown) => unknown;
  (app as unknown as { inject: unknown }).inject = (opts: { headers?: Record<string, string> } | string) => {
    const o = typeof opts === "string" ? { url: opts } : opts;
    return inject({ ...o, headers: { cookie, ...o.headers } });
  };
  return cookie;
}

export async function epub(title: string, author: string, extra = ""): Promise<Buffer> {
  const z = new JSZip();
  z.file("mimetype", "application/epub+zip", { compression: "STORE" });
  z.file("META-INF/container.xml", `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  z.file("content.opf", `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${title}</dc:title><dc:creator>${author}</dc:creator>${extra}</metadata><manifest/><spine/></package>`);
  return z.generateAsync({ type: "nodebuffer" });
}
