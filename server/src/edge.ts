import type { FastifyRequest } from "fastify";

declare module "fastify" {
  interface FastifyRequest {
    /** Set once the Cloudflare Access login on this request has been verified (see cfAccess.ts). */
    cfAccess?: { email?: string };
  }
}

/**
 * True when the request came in through Cloudflare (the tunnel), not over the tailnet or from the machine itself.
 *
 * Cloudflare adds CF-Ray and CF-Connecting-IP to every request it passes on, and a visitor can't remove them, so
 * no request through the tunnel can look like a tailnet one. A request for PUBLIC_HOSTNAME counts too. Someone
 * on the tailnet can fake these headers, but that only gets them treated as public, which is stricter, never laxer.
 */
export function viaCloudflare(req: FastifyRequest, publicHostname: string | undefined): boolean {
  const h = req.headers;
  if (h["cf-ray"] !== undefined || h["cf-connecting-ip"] !== undefined || h["cf-access-jwt-assertion"] !== undefined) return true;
  if (!publicHostname) return false;
  const hostOnly = (v: unknown) => String(v ?? "").split(",")[0]!.trim().toLowerCase().replace(/:\d+$/, "");
  return hostOnly(h.host) === publicHostname || hostOnly(h["x-forwarded-host"]) === publicHostname;
}
