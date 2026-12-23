import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/app.js";
import { signIn, testConfig } from "./helpers.js";

async function signedIn() {
  const { app } = await buildApp(testConfig(), { logger: false, background: false });
  await signIn(app);
  return app;
}

type App = Awaited<ReturnType<typeof signedIn>>;
const put = (app: App, payload: object) => app.inject({ method: "PUT", url: "/api/prefs", payload });
const get = (app: App) => app.inject({ method: "GET", url: "/api/prefs" });

test("prefs start empty and keep what was saved, with when", async () => {
  const app = await signedIn();
  try {
    const empty = await get(app);
    assert.equal(empty.statusCode, 200);
    assert.deepEqual(empty.json(), { prefs: {}, at: {} });

    const res = await put(app, { prefs: { theme: "dark", dimByProgress: false } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json().prefs, { theme: "dark", dimByProgress: false });
    assert.ok(res.json().at.theme, "has a timestamp");

    const after = (await get(app)).json();
    assert.deepEqual(after.prefs, { theme: "dark", dimByProgress: false });
    assert.equal(after.at.theme, res.json().at.theme);
  } finally {
    await app.close();
  }
});

test("each setting is last-write-wins on its own", async () => {
  const app = await signedIn();
  try {
    const t1 = new Date(Date.now() - 60_000).toISOString();
    const t2 = new Date(Date.now() - 30_000).toISOString();
    await put(app, { prefs: { theme: "light" }, at: t2 });
    // A late write made earlier on another device: the theme stays, but dimming (never set) is taken.
    const stale = await put(app, { prefs: { theme: "dark", dimByProgress: false }, at: t1 });
    assert.equal(stale.statusCode, 200);
    assert.equal(stale.json().prefs.theme, "light", "the older theme didn't replace the newer one");
    assert.equal(stale.json().prefs.dimByProgress, false);
    assert.equal(stale.json().at.theme, t2);
    assert.equal(stale.json().at.dimByProgress, t1);

    const newer = await put(app, { prefs: { theme: "system" }, at: new Date(Date.now() - 1000).toISOString() });
    assert.equal(newer.json().prefs.theme, "system");
  } finally {
    await app.close();
  }
});

test("a client clock in the future is capped at the server's", async () => {
  const app = await signedIn();
  try {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const res = await put(app, { prefs: { theme: "dark" }, at: future });
    assert.ok(Date.parse(res.json().at.theme) <= Date.now(), "never stored in the future");
    // So a change made a moment later by another device still wins.
    const next = await put(app, { prefs: { theme: "light" } });
    assert.equal(next.json().prefs.theme, "light");
  } finally {
    await app.close();
  }
});

test("bad values are refused and unknown settings are ignored", async () => {
  const app = await signedIn();
  try {
    assert.equal((await put(app, { prefs: { theme: "neon" } })).statusCode, 400);
    assert.equal((await put(app, {})).statusCode, 400);
    const res = await put(app, { prefs: { theme: "dark", fontSize: 40 } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json().prefs, { theme: "dark" });
  } finally {
    await app.close();
  }
});

test("prefs need a session", async () => {
  const { app } = await buildApp(testConfig(), { logger: false, background: false });
  try {
    await app.inject({ method: "POST", url: "/api/auth/setup", payload: { username: "owner", password: "correct horse battery" } });
    assert.equal((await app.inject({ method: "GET", url: "/api/prefs" })).statusCode, 401);
    assert.equal((await app.inject({ method: "PUT", url: "/api/prefs", payload: { prefs: { theme: "dark" } } })).statusCode, 401);
  } finally {
    await app.close();
  }
});

test("animation choices and the labs flag are kept per user (#18)", async () => {
  const app = await signedIn();
  try {
    const res = await put(app, { prefs: { animOpen: "jacket", animTurn: "fade", animShelf: "default", labs: true } });
    assert.equal(res.statusCode, 200);
    const after = (await get(app)).json();
    assert.deepEqual(after.prefs, { animOpen: "jacket", animTurn: "fade", animShelf: "default", labs: true });
    assert.ok(after.at.animTurn);
    // An id this server doesn't know is kept (a newer client may have the module); junk is refused.
    assert.equal((await put(app, { prefs: { animTurn: "page-curl-2" } })).json().prefs.animTurn, "page-curl-2");
    assert.equal((await put(app, { prefs: { animOpen: "<script>" } })).statusCode, 400);
    assert.equal((await put(app, { prefs: { animOpen: "x".repeat(41) } })).statusCode, 400);
    assert.equal((await put(app, { prefs: { labs: "yes" } })).statusCode, 400);
  } finally {
    await app.close();
  }
});
