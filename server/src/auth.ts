import { hash as argonHash, verify as argonVerify } from "argon2";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import crypto from "node:crypto";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import { clientIp, rateLimitKey, viaCloudflare } from "./edge.js";
import { HttpError } from "./library.js";

const COOKIE = "library_session";
/** Pushing expires_at forward on every request would write constantly; once an hour is plenty. */
const SLIDE_AFTER_MS = 60 * 60_000;

/** Reachable without a session. Everything else under /api needs one. */
const PUBLIC = new Set(["/api/health", "/api/auth/status", "/api/auth/setup", "/api/auth/login"]);

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

function readCookie(req: FastifyRequest, name: string): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

declare module "fastify" {
  interface FastifyRequest {
    userId?: string;
  }
}

export function registerAuth(app: FastifyInstance, db: Db, config: Config) {
  const { maxLoginFailures, loginWindowMs, sessionDays } = config.auth;
  const maxAgeSec = sessionDays * 86400;

  const setCookie = (req: FastifyRequest, reply: FastifyReply, token: string, maxAge = maxAgeSec) => {
    // X-Forwarded-Proto is only believed from a trusted proxy (TRUST_PROXY). Cloudflare always serves HTTPS to the
    // browser, so its requests get Secure even when the proxy setting is off.
    const secure = req.protocol === "https" || viaCloudflare(req, config.publicHostname) ? "; Secure" : "";
    reply.header("Set-Cookie", `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
  };

  const userCount = () => (db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;

  function createSession(req: FastifyRequest, reply: FastifyReply, userId: string) {
    const token = crypto.randomBytes(32).toString("base64url");
    db.prepare("INSERT INTO sessions (id, user_id, token_hash, user_agent, expires_at) VALUES (?, ?, ?, ?, ?)").run(
      crypto.randomUUID(),
      userId,
      sha256(token),
      String(req.headers["user-agent"] ?? "").slice(0, 200) || null,
      new Date(Date.now() + maxAgeSec * 1000).toISOString(),
    );
    setCookie(req, reply, token);
  }

  /** The signed-in user for this request's cookie, extending the session when it is getting old. */
  function currentSession(req: FastifyRequest, reply: FastifyReply) {
    const token = readCookie(req, COOKIE);
    if (!token) return null;
    const row = db
      .prepare(
        `SELECT s.id, s.expires_at, s.last_seen_at, u.id AS user_id, u.username
         FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`,
      )
      .get(sha256(token)) as { id: string; expires_at: string; last_seen_at: string; user_id: string; username: string } | undefined;
    if (!row) return null;
    const now = Date.now();
    if (Date.parse(row.expires_at) <= now) {
      db.prepare("DELETE FROM sessions WHERE id = ?").run(row.id);
      return null;
    }
    if (now - Date.parse(row.last_seen_at) > SLIDE_AFTER_MS) {
      db.prepare("UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?").run(
        new Date(now).toISOString(),
        new Date(now + maxAgeSec * 1000).toISOString(),
        row.id,
      );
      setCookie(req, reply, token);
    }
    return { sessionId: row.id, userId: row.user_id, username: row.username };
  }

  // One gate for the whole API (book files and covers live under /api too). The built web app is served
  // outside /api, so the login page still loads.
  app.addHook("onRequest", async (req, reply) => {
    // The router percent-decodes before matching ("/%61pi/library" is "/api/library"), so decide from the
    // route that matched, not the raw URL. For anything unmatched, use the decoded path, and gate when unsure.
    const route = req.routeOptions?.url;
    let decoded: string;
    try {
      decoded = decodeURIComponent(req.url.split("?")[0]!);
    } catch {
      decoded = "/api/";
    }
    const matchesApi = !!route && route.startsWith("/api/");
    if (!matchesApi && !decoded.startsWith("/api/")) return;
    if (route ? PUBLIC.has(route) : PUBLIC.has(decoded)) return;
    const session = currentSession(req, reply);
    if (!session) {
      reply.header("Cache-Control", "no-store");
      throw new HttpError(401, "Not signed in");
    }
    req.userId = session.userId;
  });

  // In memory is fine: a restart only resets the lockout. Keyed by rateLimitKey (an IPv6 /64, not one address).
  const failures = new Map<string, number[]>();
  const MAX_TRACKED = 10_000;
  const recentFailures = (ip: string) => {
    // Many different addresses could otherwise grow the map without end: drop the expired ones now and then.
    if (failures.size > MAX_TRACKED) for (const key of [...failures.keys()]) if (key !== ip) recentFailuresOf(key);
    return recentFailuresOf(ip);
  };
  const recentFailuresOf = (ip: string) => {
    const cutoff = Date.now() - loginWindowMs;
    const list = (failures.get(ip) ?? []).filter((t) => t > cutoff);
    if (list.length) failures.set(ip, list);
    else failures.delete(ip);
    return list;
  };

  const credsSchema = {
    body: {
      type: "object",
      required: ["username", "password"],
      properties: { username: { type: "string", minLength: 1, maxLength: 100 }, password: { type: "string", minLength: 1, maxLength: 500 } },
    },
  };
  type Creds = { username: string; password: string };

  app.get("/api/auth/status", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const session = currentSession(req, reply);
    return { setupRequired: userCount() === 0, authenticated: !!session, username: session?.username ?? null };
  });

  app.post<{ Body: Creds }>("/api/auth/setup", { schema: credsSchema }, async (req, reply) => {
    const username = req.body.username.trim();
    if (!username) throw new HttpError(400, "Choose a username");
    if (req.body.password.length < 8) throw new HttpError(400, "Use a password of at least 8 characters");
    if (userCount() > 0) throw new HttpError(409, "Setup is already done");
    // Whoever does setup owns the library, so on a fresh install that must not be anyone who found the public URL.
    if (viaCloudflare(req, config.publicHostname)) throw new HttpError(403, "Create the owner account over the tailnet first");
    // The hash is slow, so do it first; the count check and insert below are one synchronous step.
    const passwordHash = await argonHash(req.body.password);
    const id = crypto.randomUUID();
    const created = db.transaction(() => {
      if (userCount() > 0) return false;
      db.prepare("INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)").run(id, username, passwordHash);
      return true;
    })();
    if (!created) throw new HttpError(409, "Setup is already done");
    createSession(req, reply, id);
    return reply.status(201).send({ ok: true, username });
  });

  app.post<{ Body: Creds }>("/api/auth/login", { schema: credsSchema }, async (req, reply) => {
    const ip = rateLimitKey(clientIp(req));
    const recent = recentFailures(ip);
    if (recent.length >= maxLoginFailures) {
      const retry = Math.ceil((recent[0]! + loginWindowMs - Date.now()) / 1000);
      reply.header("Retry-After", String(Math.max(1, retry)));
      throw new HttpError(429, "Too many failed attempts. Try again later.");
    }
    // Count the attempt as a failure before the slow check, so many guesses sent at once can't all get past the
    // limit while the first ones are still being verified. A correct password clears it below.
    failures.set(ip, [...recent, Date.now()]);
    const username = req.body.username.trim();
    const user = db.prepare("SELECT id, password_hash FROM users WHERE username = ?").get(username) as
      | { id: string; password_hash: string }
      | undefined;
    // Verify even for an unknown name so timing doesn't reveal whether the username exists.
    const ok = await argonVerify(user?.password_hash ?? (await dummyHash()), req.body.password).catch(() => false);
    if (!user || !ok) throw new HttpError(401, "Wrong username or password");
    failures.delete(ip);
    createSession(req, reply, user.id);
    return { ok: true, username };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    const token = readCookie(req, COOKIE);
    if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
    setCookie(req, reply, "", 0);
    return { ok: true };
  });

  // Signs out every device, this one included.
  app.post("/api/auth/logout-all", async (req, reply) => {
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(req.userId);
    setCookie(req, reply, "", 0);
    return { ok: true };
  });
}

let dummy: Promise<string> | undefined;
const dummyHash = () => (dummy ??= argonHash(crypto.randomBytes(16).toString("hex")));
