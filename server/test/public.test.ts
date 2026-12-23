/** Behaviour that matters once the app is also reachable through Cloudflare (#14). */
import assert from "node:assert/strict";
import test from "node:test";
import type { FastifyRequest } from "fastify";
import { buildApp } from "../src/app.js";
import { viaCloudflare } from "../src/edge.js";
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
