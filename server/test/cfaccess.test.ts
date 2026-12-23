/** The optional Cloudflare Access JWT check (#14). Keys are made here and the JWKS is a stub: no network. */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { buildApp } from "../src/app.js";
import { AccessVerifier, parseCfAccess } from "../src/cfAccess.js";
import { TEST_USER, testConfig } from "./helpers.js";

const TEAM = "myteam.cloudflareaccess.com";
const AUD = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const PUBLIC = "library.example.com";
const CERTS = `https://${TEAM}/cdn-cgi/access/certs`;

const makeKey = (kid: string) => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" } };
};
const k1 = makeKey("k1");
const k2 = makeKey("k2");
const other = makeKey("k1"); // same key id as k1, different key

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const nowS = () => Math.floor(Date.now() / 1000);
function sign(key: ReturnType<typeof makeKey>, claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
  const h = b64({ alg: "RS256", kid: key.kid, typ: "JWT", ...header });
  const p = b64({ aud: [AUD], iss: `https://${TEAM}`, email: "me@example.com", sub: "user-1", iat: nowS(), exp: nowS() + 600, ...claims });
  return `${h}.${p}.${crypto.sign("RSA-SHA256", Buffer.from(`${h}.${p}`), key.privateKey).toString("base64url")}`;
}

/** A JWKS endpoint that serves whichever keys are current and counts its calls. */
function stubJwks(initial: ReturnType<typeof makeKey>[]) {
  const state = { keys: initial, calls: 0, down: false };
  const fetchFn = (async (url: string | URL) => {
    assert.equal(String(url), CERTS);
    state.calls++;
    if (state.down) throw new Error("network unreachable");
    return new Response(JSON.stringify({ keys: state.keys.map((k) => k.jwk) }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { state, fetchFn };
}

test("CF_ACCESS_* settings: both or neither, and the team domain is normalised", () => {
  assert.equal(parseCfAccess(undefined, undefined), null);
  assert.equal(parseCfAccess("", " "), null);
  assert.throws(() => parseCfAccess("myteam", undefined), /both/);
  assert.throws(() => parseCfAccess(undefined, AUD), /both/);
  assert.deepEqual(parseCfAccess("myteam", AUD), { teamDomain: TEAM, aud: AUD });
  assert.deepEqual(parseCfAccess(`https://${TEAM.toUpperCase()}/`, ` ${AUD} `), { teamDomain: TEAM, aud: AUD });
  assert.throws(() => parseCfAccess("my team/x", AUD), /not a hostname/);
});

test("a token passes only with the right signature, algorithm, audience, issuer and time", async () => {
  const { state, fetchFn } = stubJwks([k1]);
  const v = new AccessVerifier({ teamDomain: TEAM, aud: AUD }, fetchFn);
  assert.equal((await v.verify(sign(k1))).email, "me@example.com");
  assert.equal((await v.verify(sign(k1, { aud: AUD }))).sub, "user-1", "aud may be a string");

  const rejects = async (token: string, why: RegExp) => assert.rejects(v.verify(token), why);
  await rejects(sign(other), /signature/);
  await rejects(sign(k1, { aud: ["someone-else"] }), /another application/);
  await rejects(sign(k1, { iss: "https://otherteam.cloudflareaccess.com" }), /another team/);
  await rejects(sign(k1, { exp: nowS() - 120 }), /expired/);
  await rejects(sign(k1, { exp: undefined }), /expired/);
  await rejects(sign(k1, { nbf: nowS() + 600 }), /not valid yet/);
  await rejects(sign(k1, {}, { alg: "HS256" }), /RS256/);
  const [h, p] = sign(k1, {}, { alg: "none" }).split(".");
  await rejects(`${h}.${p}.`, /RS256/);
  await rejects("not-a-jwt", /Malformed/);
  await rejects("a.b.c", /Malformed/);
  // A token that was fine, with its claims changed afterwards.
  const [h2, , s2] = sign(k1).split(".");
  await rejects(`${h2}.${b64({ aud: [AUD], iss: `https://${TEAM}`, exp: nowS() + 600, email: "intruder@example.com" })}.${s2}`, /signature/);
  assert.equal(state.calls, 1, "the key set is fetched once and cached");
});

test("keys are refetched when Cloudflare rotates them, but at most once a minute; an outage keeps the old keys", async () => {
  const { state, fetchFn } = stubJwks([k1]);
  let now = Date.now();
  const v = new AccessVerifier({ teamDomain: TEAM, aud: AUD }, fetchFn, () => now);
  await v.verify(sign(k1));
  assert.equal(state.calls, 1);
  state.keys = [k1, k2];
  await assert.rejects(v.verify(sign(k2)), /unknown key/, "a refetch right after the last one is held back");
  assert.equal(state.calls, 1);
  now += 61_000;
  assert.equal((await v.verify(sign(k2))).email, "me@example.com");
  assert.equal(state.calls, 2);
  await assert.rejects(v.verify(sign(makeKey("k9"))), /unknown key/);
  assert.equal(state.calls, 2, "an unknown key id can't make us fetch on every request");
  state.down = true;
  now += 2 * 60 * 60_000;
  const fresh = sign(k1, { exp: Math.floor(now / 1000) + 600 });
  assert.equal((await v.verify(fresh)).email, "me@example.com", "stale keys still work while the endpoint is down");
  assert.equal(state.calls, 3, "it did try");
});

async function appWithAccess(jwks = stubJwks([k1])) {
  const config = testConfig();
  config.publicHostname = PUBLIC;
  config.cfAccess = { teamDomain: TEAM, aud: AUD };
  const { app } = await buildApp(config, { logger: false, background: false, fetch: jwks.fetchFn });
  return { app, jwks };
}

test("through Cloudflare a valid Access token is required; over the tailnet it isn't", async () => {
  const { app } = await appWithAccess();
  try {
    // Tailnet (or the container's own health check): no Cloudflare headers, no token needed.
    assert.equal((await app.inject({ url: "/api/health" })).statusCode, 200);
    assert.equal((await app.inject({ url: "/api/health", headers: { host: "library.tailnet.example" } })).statusCode, 200);
    // First-run setup over the tailnet still works.
    assert.equal((await app.inject({ method: "POST", url: "/api/auth/setup", payload: TEST_USER })).statusCode, 201);

    const cf = { "cf-ray": "8f00-AMS", "cf-connecting-ip": "203.0.113.9", host: PUBLIC };
    for (const headers of [cf, { host: PUBLIC }, { "cf-ray": "8f00-AMS" }]) {
      const res = await app.inject({ url: "/api/health", headers });
      assert.equal(res.statusCode, 403, JSON.stringify(headers));
      assert.equal(res.headers["cache-control"], "no-store");
    }
    const bad = await app.inject({ url: "/", headers: { ...cf, "cf-access-jwt-assertion": sign(k1, { exp: nowS() - 600 }) } });
    assert.equal(bad.statusCode, 403, "the app shell is covered too");
    assert.equal((await app.inject({ url: "/api/health", headers: { ...cf, "cf-access-jwt-assertion": sign(other) } })).statusCode, 403);

    const ok = { ...cf, "cf-access-jwt-assertion": sign(k1) };
    assert.equal((await app.inject({ url: "/api/health", headers: ok })).statusCode, 200);
    // Access is in front of the app's own login, not instead of it.
    assert.equal((await app.inject({ url: "/api/library", headers: ok })).statusCode, 401);
    const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: TEST_USER, headers: ok });
    assert.equal(login.statusCode, 200);
    assert.match(String(login.headers["set-cookie"]), /; Secure/);
    const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
    assert.equal((await app.inject({ url: "/api/library", headers: { ...ok, cookie } })).statusCode, 200);
    assert.equal((await app.inject({ url: "/api/library", headers: { ...cf, cookie } })).statusCode, 403, "a session alone isn't enough");
  } finally {
    await app.close();
  }
});

test("CF-Connecting-IP is used for the login limit only on verified Cloudflare requests", async () => {
  const { app } = await appWithAccess();
  try {
    await app.inject({ method: "POST", url: "/api/auth/setup", payload: TEST_USER });
    const bad = { ...TEST_USER, password: "not the password" };
    // Everything through the tunnel arrives from the same proxy address; Cloudflare says who the visitor is.
    const via = (visitor: string, payload = bad) =>
      app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload,
        remoteAddress: "172.18.0.5",
        headers: { "cf-ray": "8f00-AMS", "cf-connecting-ip": visitor, "cf-access-jwt-assertion": sign(k1) },
      });
    for (let i = 0; i < 5; i++) assert.equal((await via("203.0.113.9")).statusCode, 401);
    assert.equal((await via("203.0.113.9")).statusCode, 429);
    assert.equal((await via("198.51.100.4", TEST_USER)).statusCode, 200, "another visitor isn't locked out with them");
    // On the tailnet a client can't pick its own CF-Connecting-IP: the header makes it a Cloudflare request, which needs a token.
    const spoofed = await app.inject({ method: "POST", url: "/api/auth/login", payload: TEST_USER, headers: { "cf-connecting-ip": "198.51.100.77" } });
    assert.equal(spoofed.statusCode, 403);
  } finally {
    await app.close();
  }
});

test("if the Access keys can't be fetched, Cloudflare requests get 503 and tailnet ones still work", async () => {
  const jwks = stubJwks([k1]);
  jwks.state.down = true;
  const { app } = await appWithAccess(jwks);
  try {
    const res = await app.inject({ url: "/api/health", headers: { "cf-ray": "8f00-AMS", "cf-access-jwt-assertion": sign(k1) } });
    assert.equal(res.statusCode, 503);
    assert.equal((await app.inject({ url: "/api/health" })).statusCode, 200);
  } finally {
    await app.close();
  }
});
