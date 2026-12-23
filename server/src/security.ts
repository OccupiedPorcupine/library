import type { FastifyInstance, FastifyRequest } from "fastify";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** sha256 sources for the inline <script>s of the built page, so the CSP allows exactly those and nothing else inline. */
export function inlineScriptHashes(html: string): string[] {
  return [...html.matchAll(/<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi)].map(
    (m) => `'sha256-${crypto.createHash("sha256").update(m[1]!).digest("base64")}'`,
  );
}

/**
 * The policy for the app's page. Scripts only from this site (plus the page's own inline theme script, by hash): book
 * content runs in same-origin blob: iframes (foliate-js has to allow scripts there because of a WebKit bug), so without
 * this an EPUB with a <script> could call the API as you. Styles may be inline (books and the reader set them), and
 * book images, fonts and chapters come from blob: and data: URLs.
 */
export function appCsp(scriptHashes: string[]): string {
  return [
    "default-src 'self'",
    `script-src 'self'${scriptHashes.map((h) => ` ${h}`).join("")}`,
    "style-src 'self' 'unsafe-inline' blob:",
    "img-src 'self' blob: data:",
    "font-src 'self' blob: data:",
    "media-src 'self' blob: data:",
    "connect-src 'self' blob: data:",
    "worker-src 'self' blob:",
    "frame-src 'self' blob:",
    "child-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    // 'self', not 'none': WebKit applies the page's policy to the blob: chapter frames it creates, and 'none' blanks them.
    "frame-ancestors 'self'",
  ].join("; ");
}

/** API responses are data, never pages: if one is opened directly (a .txt book, say), nothing in it can run. */
const API_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox";

const isApi = (req: FastifyRequest) => req.url.startsWith("/api/") || (req.routeOptions?.url ?? "").startsWith("/api/");

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Security headers on every response, a strict CSP on the page, and no changes from other sites.
 *
 * SameSite=Lax keeps the cookie off cross-site POSTs, but every subdomain of the public domain counts as the same
 * site, so another app on example.com could still post here with your cookie. Browsers say where a request came
 * from in Sec-Fetch-Site; anything that changes data must come from this exact origin.
 */
export function registerSecurity(app: FastifyInstance, webDist: string) {
  app.addHook("onRequest", async (req, reply) => {
    if (SAFE_METHODS.has(req.method)) return;
    const site = req.headers["sec-fetch-site"];
    if (site === "cross-site" || site === "same-site") {
      reply.header("Cache-Control", "no-store");
      return reply.status(403).send({ error: "Cross-site request refused" });
    }
  });

  let hashes: string[] = [];
  try {
    hashes = inlineScriptHashes(fs.readFileSync(path.join(webDist, "index.html"), "utf8"));
  } catch {
    // no built web app (development, tests): nothing inline to allow
  }
  const pageCsp = appCsp(hashes);

  app.addHook("onSend", async (req, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "same-origin");
    reply.header("X-Frame-Options", "SAMEORIGIN");
    reply.header("Cross-Origin-Opener-Policy", "same-origin");
    reply.header("Cross-Origin-Resource-Policy", "same-origin");
    reply.header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
    // Only over HTTPS (tailscale serve, Cloudflare): browsers ignore it on plain HTTP anyway.
    if (req.protocol === "https") reply.header("Strict-Transport-Security", "max-age=31536000");
    if (isApi(req)) {
      reply.header("Content-Security-Policy", API_CSP);
      // Everything under /api is behind the login. Routes that may be cached (book files, covers, chapters) say so
      // with "private, ...", which no shared cache stores; the rest must not be stored anywhere, Cloudflare included.
      if (!reply.hasHeader("cache-control")) reply.header("Cache-Control", "private, no-store");
    } else if (/^text\/html/i.test(String(reply.getHeader("content-type") ?? ""))) reply.header("Content-Security-Policy", pageCsp);
    return payload;
  });
}
