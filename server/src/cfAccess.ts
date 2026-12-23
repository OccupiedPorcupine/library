/**
 * Optional defence in depth for public access (#14): requests that come through Cloudflare must carry a valid
 * Cloudflare Access login (the Cf-Access-Jwt-Assertion header), so a mistake in the Access policy, or someone
 * reaching the tunnel some other way, still can't get to the app's own login. Tailnet requests are left alone.
 */
import type { FastifyInstance } from "fastify";
import crypto, { type KeyObject } from "node:crypto";
import { viaCloudflare } from "./edge.js";

export type CfAccessConfig = { teamDomain: string; aud: string };

/** Both set turns the check on; neither leaves it off; only one is a mistake worth stopping for. */
export function parseCfAccess(team: string | undefined, aud: string | undefined): CfAccessConfig | null {
  const t = (team ?? "").trim().toLowerCase();
  const a = (aud ?? "").trim();
  if (!t && !a) return null;
  if (!t || !a) throw new Error("Set both CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD, or neither");
  let domain = t.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (!domain.includes(".")) domain += ".cloudflareaccess.com";
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) throw new Error(`CF_ACCESS_TEAM_DOMAIN is not a hostname: ${team}`);
  return { teamDomain: domain, aud: a };
}

export type AccessClaims = { aud: string | string[]; iss: string; exp: number; nbf?: number; iat?: number; email?: string; sub?: string };

export class AccessError extends Error {
  constructor(
    message: string,
    readonly status = 403,
  ) {
    super(message);
  }
}

const KEYS_FRESH_MS = 60 * 60_000;
/** An unknown key id makes us fetch the key set again (Cloudflare rotates keys), but not more often than this. */
const REFETCH_MIN_MS = 60_000;
const LEEWAY_S = 60;

const b64json = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;

/** Checks Access tokens: RS256 against the team's published keys (cached), plus audience, issuer and expiry. */
export class AccessVerifier {
  private keys = new Map<string, KeyObject>();
  private fetchedAt = 0;
  private triedAt = -Infinity;
  private fetching: Promise<void> | null = null;
  readonly certsUrl: string;
  readonly issuer: string;

  constructor(
    private cfg: CfAccessConfig,
    private fetchFn: typeof fetch = fetch,
    private now: () => number = Date.now,
  ) {
    this.issuer = `https://${cfg.teamDomain}`;
    this.certsUrl = `${this.issuer}/cdn-cgi/access/certs`;
  }

  async verify(token: string): Promise<AccessClaims> {
    const parts = token.split(".");
    if (parts.length !== 3) throw new AccessError("Malformed Access token");
    let header: Record<string, unknown>;
    let claims: AccessClaims;
    try {
      header = b64json(parts[0]!);
      claims = b64json(parts[1]!) as unknown as AccessClaims;
    } catch {
      throw new AccessError("Malformed Access token");
    }
    if (header.alg !== "RS256") throw new AccessError("Access token must be RS256");
    if (typeof header.kid !== "string") throw new AccessError("Access token has no key id");
    const key = await this.key(header.kid);
    const signed = crypto.verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2]!, "base64url"));
    if (!signed) throw new AccessError("Bad Access token signature");

    const nowS = this.now() / 1000;
    const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!auds.includes(this.cfg.aud)) throw new AccessError("Access token is for another application");
    if (claims.iss !== this.issuer) throw new AccessError("Access token is from another team");
    if (typeof claims.exp !== "number" || nowS > claims.exp + LEEWAY_S) throw new AccessError("Access token has expired");
    if (typeof claims.nbf === "number" && nowS < claims.nbf - LEEWAY_S) throw new AccessError("Access token is not valid yet");
    return claims;
  }

  private async key(kid: string): Promise<KeyObject> {
    const now = this.now();
    const wanted = now - this.fetchedAt > KEYS_FRESH_MS || !this.keys.has(kid);
    if (wanted && (this.fetching || now - this.triedAt > REFETCH_MIN_MS)) {
      if (!this.fetching) this.triedAt = now;
      try {
        await (this.fetching ??= this.fetchKeys().finally(() => (this.fetching = null)));
      } catch (e) {
        // Keep using the keys we have if Cloudflare can't be reached for a moment.
        if (!this.keys.size) throw new AccessError(`Couldn't fetch the Cloudflare Access keys: ${(e as Error).message}`, 503);
      }
    }
    if (!this.keys.size) throw new AccessError("Couldn't fetch the Cloudflare Access keys", 503);
    const key = this.keys.get(kid);
    if (!key) throw new AccessError("Access token signed with an unknown key");
    return key;
  }

  private async fetchKeys() {
    const res = await this.fetchFn(this.certsUrl, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { keys?: (crypto.JsonWebKey & { kid?: string })[] };
    const keys = new Map<string, KeyObject>();
    for (const jwk of body.keys ?? []) {
      if (jwk.kty !== "RSA" || typeof jwk.kid !== "string") continue;
      try {
        keys.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: "jwk" }));
      } catch {
        // skip a key we can't read
      }
    }
    if (!keys.size) throw new Error("no usable keys");
    this.keys = keys;
    this.fetchedAt = this.now();
  }
}

/** Turns the check on when CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD are set. Must be registered before the session gate. */
export function registerCfAccess(
  app: FastifyInstance,
  config: { cfAccess: CfAccessConfig | null; publicHostname: string | undefined },
  fetchFn?: typeof fetch,
) {
  if (!config.cfAccess) return;
  const verifier = new AccessVerifier(config.cfAccess, fetchFn);
  app.addHook("onRequest", async (req, reply) => {
    if (!viaCloudflare(req, config.publicHostname)) return;
    const token = req.headers["cf-access-jwt-assertion"];
    let status = 403;
    let error = "A Cloudflare Access login is required";
    if (typeof token === "string" && token) {
      try {
        const claims = await verifier.verify(token);
        req.cfAccess = { email: claims.email };
        return;
      } catch (e) {
        if (!(e instanceof AccessError)) throw e;
        status = e.status;
        error = e.message;
        req.log.warn({ reason: e.message }, "Cloudflare Access check failed");
      }
    }
    reply.header("Cache-Control", "no-store");
    return reply.status(status).send({ error });
  });
}
