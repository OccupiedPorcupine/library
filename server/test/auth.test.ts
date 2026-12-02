import assert from "node:assert/strict";
import test from "node:test";
import { buildApp } from "../src/app.js";
import { TEST_USER, testConfig } from "./helpers.js";

const cookieOf = (res: { headers: Record<string, unknown> }) => String(res.headers["set-cookie"]).split(";")[0]!;

async function setup() {
  const { app } = await buildApp(testConfig(), { logger: false, background: false });
  const res = await app.inject({ method: "POST", url: "/api/auth/setup", payload: TEST_USER });
  return { app, res, cookie: cookieOf(res) };
}

test("everything under /api needs a session, except health and the auth endpoints", async () => {
  const { app } = await buildApp(testConfig(), { logger: false, background: false });
  try {
    for (const url of ["/api/library", "/api/books/x", "/api/books/x/file", "/api/books/x/cover", "/api/books/x/annotations", "/api/nope"]) {
      assert.equal((await app.inject({ url })).statusCode, 401, url);
    }
    assert.equal((await app.inject({ method: "POST", url: "/api/books/move", payload: {} })).statusCode, 401);
    assert.equal((await app.inject({ url: "/api/health" })).statusCode, 200);
    const status = (await app.inject({ url: "/api/auth/status" })).json();
    assert.deepEqual(status, { setupRequired: true, authenticated: false, username: null });
  } finally {
    await app.close();
  }
});

test("percent-encoded and odd paths cannot get around the session check", async () => {
  const { app } = await buildApp(testConfig(), { logger: false, background: false });
  try {
    for (const url of ["/%61pi/library", "/%61pi/books/x/file", "/api%2Flibrary", "/api/health/../library", "/%61pi/%6Cibrary?x=1", "/api/%zz", "//api/library"]) {
      const res = await app.inject({ url });
      assert.notEqual(res.statusCode, 200, url);
      assert.ok(!res.body.includes("shelves"), url);
    }
    assert.equal((await app.inject({ url: "/%61pi/library" })).statusCode, 401);
    assert.equal((await app.inject({ url: "/%61pi/health" })).statusCode, 200, "public routes stay public");
  } finally {
    await app.close();
  }
});

test("setup works once, signs you in, and sets a safe cookie", async () => {
  const { app, res, cookie } = await setup();
  try {
    assert.equal(res.statusCode, 201);
    const setCookie = String(res.headers["set-cookie"]);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Max-Age=15552000/);
    assert.doesNotMatch(setCookie, /Secure/);
    assert.equal((await app.inject({ url: "/api/library", headers: { cookie } })).statusCode, 200);

    const again = await app.inject({ method: "POST", url: "/api/auth/setup", payload: { username: "intruder", password: "another password" } });
    assert.equal(again.statusCode, 409);
    const status = (await app.inject({ url: "/api/auth/status", headers: { cookie } })).json();
    assert.deepEqual(status, { setupRequired: false, authenticated: true, username: "owner" });
  } finally {
    await app.close();
  }
});

test("setup rejects short passwords; the cookie is Secure behind an HTTPS proxy", async () => {
  const { app } = await buildApp(testConfig(), { logger: false, background: false });
  try {
    const short = await app.inject({ method: "POST", url: "/api/auth/setup", payload: { username: "owner", password: "short" } });
    assert.equal(short.statusCode, 400);
    const ok = await app.inject({ method: "POST", url: "/api/auth/setup", payload: TEST_USER, headers: { "x-forwarded-proto": "https" } });
    assert.match(String(ok.headers["set-cookie"]), /; Secure/);
  } finally {
    await app.close();
  }
});

test("login, logout, and logout everywhere", async () => {
  const { app, cookie: first } = await setup();
  try {
    assert.equal((await app.inject({ method: "POST", url: "/api/auth/login", payload: { ...TEST_USER, password: "wrong password" } })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "nobody", password: "whatever1" } })).statusCode, 401);

    const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: TEST_USER });
    assert.equal(login.statusCode, 200);
    const second = cookieOf(login);
    assert.notEqual(first, second);
    assert.equal((await app.inject({ url: "/api/library", headers: { cookie: second } })).statusCode, 200);

    // Plain logout ends only this session.
    const out = await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: second } });
    assert.equal(out.statusCode, 200);
    assert.match(String(out.headers["set-cookie"]), /Max-Age=0/);
    assert.equal((await app.inject({ url: "/api/library", headers: { cookie: second } })).statusCode, 401);
    assert.equal((await app.inject({ url: "/api/library", headers: { cookie: first } })).statusCode, 200);

    // Logout everywhere ends all of them.
    const third = cookieOf(await app.inject({ method: "POST", url: "/api/auth/login", payload: TEST_USER }));
    assert.equal((await app.inject({ method: "POST", url: "/api/auth/logout-all", headers: { cookie: third } })).statusCode, 200);
    for (const c of [first, third]) assert.equal((await app.inject({ url: "/api/library", headers: { cookie: c } })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: "/api/auth/logout-all" })).statusCode, 401);
  } finally {
    await app.close();
  }
});

test("sessions expire, and a session more than an hour old slides forward", async () => {
  const { app, db, cookie } = await setupWithDb();
  try {
    const week = new Date(Date.now() + 7 * 86400_000).toISOString();
    db.prepare("UPDATE sessions SET expires_at = ?, last_seen_at = ?").run(week, new Date(Date.now() - 2 * 3600_000).toISOString());
    const res = await app.inject({ url: "/api/library", headers: { cookie } });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers["set-cookie"]), /Max-Age=15552000/);
    const row = db.prepare("SELECT expires_at FROM sessions").get() as { expires_at: string };
    assert.ok(Date.parse(row.expires_at) > Date.now() + 170 * 86400_000);

    db.prepare("UPDATE sessions SET expires_at = ?").run(new Date(Date.now() - 1000).toISOString());
    assert.equal((await app.inject({ url: "/api/library", headers: { cookie } })).statusCode, 401);
  } finally {
    await app.close();
  }
});

async function setupWithDb() {
  const built = await buildApp(testConfig(), { logger: false, background: false });
  const res = await built.app.inject({ method: "POST", url: "/api/auth/setup", payload: TEST_USER });
  return { app: built.app, db: built.db, cookie: cookieOf(res) };
}

test("a spoofed X-Forwarded-For prefix does not reset the lockout; TRUST_PROXY parses", async () => {
  const { app } = await setup();
  try {
    const bad = { ...TEST_USER, password: "not the password" };
    // The proxy in front appends the real client (10.9.9.9); the client sends a different first entry each time.
    const post = (n: number, password = bad.password) =>
      app.inject({
        method: "POST",
        url: "/api/auth/login",
        payload: { ...TEST_USER, password },
        headers: { "x-forwarded-for": `1.2.3.${n}, 10.9.9.9` },
      });
    for (let i = 0; i < 5; i++) assert.equal((await post(i)).statusCode, 401);
    assert.equal((await post(99)).statusCode, 429);
    assert.equal((await post(100, TEST_USER.password)).statusCode, 429);
  } finally {
    await app.close();
  }
  const { parseTrustProxy } = await import("../src/config.js");
  const one = parseTrustProxy("1") as (a: string, hop: number) => boolean;
  assert.deepEqual([one("x", 0), one("x", 1)], [true, false]);
  const two = parseTrustProxy("2") as (a: string, hop: number) => boolean;
  assert.deepEqual([two("x", 1), two("x", 2)], [true, false]);
  assert.equal(parseTrustProxy("0"), false);
  assert.equal(parseTrustProxy("false"), false);
  assert.equal(typeof parseTrustProxy("true"), "function");
  assert.deepEqual(parseTrustProxy("10.0.0.0/8, 192.168.1.5"), ["10.0.0.0/8", "192.168.1.5"]);
});

test("login failures are rate limited per IP", async () => {
  const { app, cookie } = await setup();
  try {
    const bad = { ...TEST_USER, password: "not the password" };
    for (let i = 0; i < 5; i++) {
      assert.equal((await app.inject({ method: "POST", url: "/api/auth/login", payload: bad, remoteAddress: "10.0.0.1" })).statusCode, 401);
    }
    const blocked = await app.inject({ method: "POST", url: "/api/auth/login", payload: bad, remoteAddress: "10.0.0.1" });
    assert.equal(blocked.statusCode, 429);
    assert.ok(Number(blocked.headers["retry-after"]) > 0);
    // Even the right password is refused while locked out; another IP is unaffected.
    assert.equal((await app.inject({ method: "POST", url: "/api/auth/login", payload: TEST_USER, remoteAddress: "10.0.0.1" })).statusCode, 429);
    assert.equal((await app.inject({ method: "POST", url: "/api/auth/login", payload: TEST_USER, remoteAddress: "10.0.0.2" })).statusCode, 200);
    // Existing sessions keep working.
    assert.equal((await app.inject({ url: "/api/library", headers: { cookie } })).statusCode, 200);
  } finally {
    await app.close();
  }
});
