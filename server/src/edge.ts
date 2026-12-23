import type { FastifyRequest } from "fastify";
import net from "node:net";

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

/**
 * The visitor's address. CF-Connecting-IP is only believed once the Access login on the request has been verified,
 * which proves Cloudflare sent it. Otherwise it's req.ip, which follows TRUST_PROXY: through the tunnel that is the
 * address Cloudflare appended to X-Forwarded-For, and a header a tailnet client adds changes nothing.
 */
export function clientIp(req: FastifyRequest): string {
  const cf = req.headers["cf-connecting-ip"];
  if (req.cfAccess && typeof cf === "string" && net.isIP(cf.trim())) return cf.trim();
  return req.ip;
}

/**
 * What login failures are counted against: the address itself for IPv4, its /64 for IPv6. One IPv6 connection
 * usually comes with a whole /64, so counting single addresses would let one machine try forever.
 */
export function rateLimitKey(ip: string): string {
  const addr = ip.replace(/%.*$/, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
  if (mapped) return mapped[1]!;
  if (net.isIPv6(addr)) return `${expandV6(addr).slice(0, 4).join(":")}::/64`;
  return addr;
}

function expandV6(addr: string): string[] {
  let s = addr.toLowerCase();
  // A dotted IPv4 tail ("64:ff9b::1.2.3.4") becomes two groups.
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    s = s.slice(0, v4.index) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = s.split("::") as [string, string | undefined];
  const left = head ? head.split(":") : [];
  const right = tail === undefined ? [] : tail ? tail.split(":") : [];
  const zeros = tail === undefined ? [] : Array(Math.max(0, 8 - left.length - right.length)).fill("0");
  return [...left, ...zeros, ...right].map((g) => parseInt(g, 16).toString(16));
}
