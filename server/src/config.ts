import path from "node:path";
import { parseCfAccess } from "./cfAccess.js";

function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v === undefined || v === "") {
    if (fallback === undefined) throw new Error(`Missing required env var ${name}`);
    return fallback;
  }
  return v;
}

/**
 * How many proxies sit in front of the app: a number of hops (1 = only the proxy directly in front,
 * which appends the real client IP; anything the client put earlier in X-Forwarded-For is ignored),
 * false/0 for none, or a comma-separated list of proxy IPs/CIDRs to trust.
 */
// Fastify turns a bare number into "trust nobody", so a hop count is spelled out as a function: trust the first n addresses in the chain (the socket peer, then X-Forwarded-For from the right).
const hops = (n: number): TrustProxy => (n > 0 ? (_addr, hop) => hop < n : false);

export type TrustProxy = false | string[] | ((addr: string, hop: number) => boolean);

export function parseTrustProxy(v: string): TrustProxy {
  const s = v.trim().toLowerCase();
  if (s === "false" || s === "0" || s === "") return false;
  // "true" used to mean "trust everything", which lets a client choose its own IP; treat it as one hop.
  if (s === "true") return hops(1);
  if (/^\d+$/.test(s)) return hops(Number(s));
  return v.split(",").map((x) => x.trim()).filter(Boolean);
}

const dataDir = path.resolve(env("DATA_DIR", "./data"));

export const config = {
  port: Number(env("PORT", "8080")),
  host: env("HOST", "0.0.0.0"),
  dataDir,
  dbPath: path.join(dataDir, "library.db"),
  /** Built web app to serve in production. */
  webDist: path.resolve(env("WEB_DIST", path.join(import.meta.dirname, "../../web/dist"))),
  /** Look up missing metadata and covers on Open Library and Google Books. */
  metadataOnline: env("METADATA_ONLINE", "true") === "true",
  /** Optional: raises Google Books' anonymous rate limit. Keep it in .env, never in git. */
  googleBooksApiKey: process.env.GOOGLE_BOOKS_API_KEY || undefined,
  /** AI pass on upload (clean metadata, shelf sorting). Off without a key; the key stays in .env. */
  openai: {
    apiKey: process.env.OPENAI_API_KEY || undefined,
    model: env("OPENAI_MODEL", "gpt-4o-mini"),
    baseUrl: env("OPENAI_BASE_URL", "https://api.openai.com/v1"),
  },
  /** Let the AI put new books on existing shelves by itself (new shelves are only ever suggested). */
  aiAutoShelve: env("AI_AUTO_SHELVE", "true") === "true",
  /** Behind tailscale serve / cloudflared: believe X-Forwarded-For and X-Forwarded-Proto. */
  trustProxy: parseTrustProxy(env("TRUST_PROXY", "1")),
  /** The hostname Cloudflare serves the app on (#14), e.g. library.example.com. Requests for it count as from the internet. */
  publicHostname: (process.env.PUBLIC_HOSTNAME ?? "").trim().toLowerCase() || undefined,
  /** Optional: requests through Cloudflare must carry a valid Access login (see docs/cloudflare.md). Both set turns it on. */
  cfAccess: parseCfAccess(process.env.CF_ACCESS_TEAM_DOMAIN, process.env.CF_ACCESS_AUD),
  auth: {
    /** Login failures allowed per IP within the window before it is locked out. */
    maxLoginFailures: Number(env("LOGIN_MAX_FAILURES", "5")),
    loginWindowMs: Number(env("LOGIN_WINDOW_MINUTES", "15")) * 60_000,
    /** Sessions end after this many days without a visit (each visit pushes the end forward). */
    sessionDays: Math.max(1, Number(env("SESSION_DAYS", "30")) || 30),
  },
  /** Rebuildable page previews (#72): where they live and how much disk they may use before the least recently opened books are dropped. */
  previews: {
    dir: path.resolve(env("PREVIEW_CACHE_DIR", path.join(dataDir, "previews"))),
    maxBytes: Number(env("PREVIEW_CACHE_MB", "2048")) * 1024 * 1024,
  },
  maxUploadBytes: Number(env("MAX_UPLOAD_MB", "1024")) * 1024 * 1024,
  /** The app's address as people open it, for links in exported notes (#17); else the request's own origin. */
  publicUrl: (process.env.PUBLIC_URL || "").replace(/\/+$/, "") || undefined,
  /** Keep a Markdown file of each book's notes in this folder (#17); off when empty. */
  exportDir: process.env.EXPORT_DIR ? path.resolve(process.env.EXPORT_DIR) : undefined,
  /** Experiment #74: time storage reads per request, as a Server-Timing header and/or a log line. Off by default. */
  storageTiming: { header: env("STORAGE_TIMING", "false") === "true", log: env("STORAGE_TIMING_LOG", "false") === "true" },
  /**
   * Optional conversion to EPUB with Calibre's ebook-convert (#15), off unless one of these is set: the URL
   * of the converter sidecar (converter/ in this repo), or a local ebook-convert (a name on PATH or a path).
   */
  converter: {
    url: process.env.CONVERTER_URL || undefined,
    command: process.env.EBOOK_CONVERT_PATH || undefined,
    timeoutMs: Number(env("CONVERT_TIMEOUT_SECONDS", "300")) * 1000,
    maxInputBytes: Number(env("CONVERT_MAX_INPUT_MB", "200")) * 1024 * 1024,
    maxOutputBytes: Number(env("CONVERT_MAX_OUTPUT_MB", "200")) * 1024 * 1024,
    /** Convert formats the reader can't open at all (DOCX, RTF...) as soon as they are added. */
    onImport: env("CONVERT_ON_IMPORT", "true") === "true",
  },
  /** Look for new files in storage this often (#3); 0 turns the periodic scan off. */
  scanIntervalMinutes: Math.max(0, Number(env("SCAN_INTERVAL_MINUTES", "30"))) || 0,
  /** Scan storage after every upload, through the app or into the storage folder (#105). */
  autoSync: env("AUTO_SYNC", "true") === "true",
  /** How long uploads and copies must be quiet before that scan. */
  syncDelayMs: 3000,
  /** A file changed more recently than this may still be being copied: a scan checks it twice. */
  scanSettleMs: 2000,
  storage: {
    driver: env("STORAGE_DRIVER", "local") as "local" | "s3",
    localPath: path.resolve(env("LOCAL_STORAGE_PATH", path.join(dataDir, "books"))),
    s3: {
      endpoint: process.env.S3_ENDPOINT,
      region: env("S3_REGION", "us-east-1"),
      bucket: env("S3_BUCKET", "library"),
      accessKeyId: process.env.S3_ACCESS_KEY_ID ?? "",
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "",
      forcePathStyle: env("S3_FORCE_PATH_STYLE", "true") === "true",
      prefix: process.env.S3_PREFIX ?? "",
    },
  },
};

export type Config = typeof config;
