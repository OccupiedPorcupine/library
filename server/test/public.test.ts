/** Behaviour that matters once the app is also reachable through Cloudflare (#14). */
import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyRequest } from "fastify";
import { buildApp } from "../src/app.js";
import { rateLimitKey, viaCloudflare } from "../src/edge.js";
import { TEST_USER, testConfig } from "./helpers.js";

const PUBLIC = "library.example.com";
const req = (headers: Record<string, string>) => ({ headers }) as unknown as FastifyRequest;

test("requests through Cloudflare are told apart from tailnet ones", () => {
  assert.equal(viaCloudflare(req({ host: "library.tailnet.example" }), PUBLIC), false);
  assert.equal(viaCloudflare(req({ host: "127.0.0.1:8080" }), undefined), false);
  assert.equal(viaCloudflare(req({ host: "x", "cf-ray": "8f00-AMS" }), undefined), true, "Cloudflare always adds CF-Ray");
  assert.equal(viaCloudflare(req({ host: "x", "cf-connecting-ip": "203.0.113.9" }), undefined), true);
  assert.equal(viaCloudflare(req({ host: "x", "cf-access-jwt-assertion": "a.b.c" }), undefined), true);
  assert.equal(viaCloudflare(req({ host: "Library.Example.com:443" }), PUBLIC), true);
  assert.equal(viaCloudflare(req({ host: "127.0.0.1:8080", "x-forwarded-host": PUBLIC }), PUBLIC), true);
  assert.equal(viaCloudflare(req({ host: "library.example.com.evil.test" }), PUBLIC), false);
});

test("the owner account can't be created through Cloudflare, only over the tailnet", async () => {
  const config = testConfig();
  config.publicHostname = PUBLIC;
  const { app } = await buildApp(config, { logger: false, background: false });
  try {
    for (const headers of [{ "cf-ray": "8f00-AMS", "cf-connecting-ip": "203.0.113.9" }, { host: PUBLIC }]) {
      const res = await app.inject({ method: "POST", url: "/api/auth/setup", payload: TEST_USER, headers });
      assert.equal(res.statusCode, 403, JSON.stringify(headers));
      assert.equal(res.headers["set-cookie"], undefined);
    }
    assert.equal((await app.inject({ url: "/api/auth/status" })).json().setupRequired, true);
    const tailnet = await app.inject({ method: "POST", url: "/api/auth/setup", payload: TEST_USER, headers: { host: "library.tailnet.example" } });
    assert.equal(tailnet.statusCode, 201);
  } finally {
    await app.close();
  }
});

test("guesses sent all at once can't get past the login limit", async () => {
  const { app } = await buildApp(testConfig(), { logger: false, background: false });
  try {
    await app.inject({ method: "POST", url: "/api/auth/setup", payload: TEST_USER });
    const bad = { ...TEST_USER, password: "not the password" };
    const results = await Promise.all(
      Array.from({ length: 20 }, () => app.inject({ method: "POST", url: "/api/auth/login", payload: bad, remoteAddress: "10.0.0.7" })),
    );
    const codes = results.map((r) => r.statusCode);
    assert.equal(codes.filter((c) => c === 401).length, 5, codes.join(","));
    assert.equal(codes.filter((c) => c === 429).length, 15);
  } finally {
    await app.close();
  }
});

test("login failures from IPv6 count per /64, so rotating addresses in one network doesn't reset them", async () => {
  assert.equal(rateLimitKey("203.0.113.9"), "203.0.113.9");
  assert.equal(rateLimitKey("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(rateLimitKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), "2001:db8:1:2::/64");
  assert.equal(rateLimitKey("2001:DB8:1:2::1"), "2001:db8:1:2::/64");
  assert.equal(rateLimitKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(rateLimitKey("fe80::1%en0"), "fe80:0:0:0::/64");
  assert.equal(rateLimitKey("::1"), "0:0:0:0::/64");
  assert.equal(rateLimitKey("64:ff9b::192.0.2.1"), "64:ff9b:0:0::/64");

  const { app } = await buildApp(testConfig(), { logger: false, background: false });
  try {
    await app.inject({ method: "POST", url: "/api/auth/setup", payload: TEST_USER });
    const bad = { ...TEST_USER, password: "not the password" };
    const from = (remoteAddress: string, payload = bad) => app.inject({ method: "POST", url: "/api/auth/login", payload, remoteAddress });
    for (let i = 1; i <= 5; i++) assert.equal((await from(`2001:db8:1:2::${i.toString(16)}`)).statusCode, 401);
    assert.equal((await from("2001:db8:1:2:ffff::99")).statusCode, 429, "same /64, new address");
    assert.equal((await from("2001:db8:1:3::1", TEST_USER)).statusCode, 200, "another /64 is unaffected");
  } finally {
    await app.close();
  }
});

test("the session cookie is Secure through Cloudflare even without a trusted proxy, and lasts SESSION_DAYS", async () => {
  const config = testConfig();
  config.trustProxy = false;
  config.auth.sessionDays = 30;
  const { app } = await buildApp(config, { logger: false, background: false });
  try {
    await app.inject({ method: "POST", url: "/api/auth/setup", payload: TEST_USER });
    const login = (headers: Record<string, string>) => app.inject({ method: "POST", url: "/api/auth/login", payload: TEST_USER, headers });
    const tailnet = String((await login({ "x-forwarded-proto": "https" })).headers["set-cookie"]);
    assert.doesNotMatch(tailnet, /Secure/, "X-Forwarded-Proto is ignored without TRUST_PROXY");
    const public_ = String((await login({ "cf-ray": "8f00-AMS", "x-forwarded-proto": "https" })).headers["set-cookie"]);
    assert.match(public_, /; Secure/);
    assert.match(public_, /HttpOnly/);
    assert.match(public_, /SameSite=Lax/);
    assert.match(public_, /Max-Age=2592000(;|$)/);
  } finally {
    await app.close();
  }
});
