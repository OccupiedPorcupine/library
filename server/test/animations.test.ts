import assert from "node:assert/strict";
import test from "node:test";
import { MODULES, modulesFor, pick } from "../../web/src/animations/registry.ts";
import { SLOT_PREF, SLOTS, type MotionEnv } from "../../web/src/animations/slots.ts";

// Animation modules (#18): the registry, choosing a module, the labs flag, reduced motion and low power,
// and a choice that is kept. The runtime half runs against a stand-in localStorage and matchMedia.

const env = (over: Partial<MotionEnv> = {}): MotionEnv => ({ labs: false, reducedMotion: false, lowPower: false, ...over });

test("every slot has a default and a none module, and ids are unique and storable", () => {
  for (const slot of SLOTS) {
    const ids = MODULES.filter((m) => m.slot === slot).map((m) => m.id);
    assert.ok(ids.includes("default"), `${slot} has a default`);
    assert.ok(ids.includes("none"), `${slot} has none`);
    assert.equal(new Set(ids).size, ids.length, `${slot} ids are unique`);
    // The server keeps ids of this form (server/src/prefs.ts).
    for (const id of ids) assert.match(id, /^[a-z0-9-]{1,40}$/);
  }
  assert.ok(MODULES.every((m) => SLOTS.includes(m.slot) && m.name));
  assert.deepEqual(Object.keys(SLOT_PREF).sort(), [...SLOTS].sort());
});

test("each module loads and gives its slot's interface", async () => {
  for (const m of MODULES) {
    const impl = (await m.load()).default as unknown as Record<string, unknown>;
    assert.equal(typeof impl, "object", `${m.slot}/${m.id}`);
    if (m.slot === "open") assert.equal(typeof impl.play, "function", `${m.id} plays`);
    if (m.slot === "turn") {
      assert.equal(typeof impl.slide, "boolean", `${m.id} says whether foliate slides`);
      // Without foliate's slide, the module must animate the page itself (except "none").
      if (!impl.slide && m.id !== "none") assert.equal(typeof impl.play, "function", `${m.id} plays`);
    }
    if (m.slot === "shelf" && impl.mount !== undefined) assert.equal(typeof impl.mount, "function");
  }
  const none = (await MODULES.find((m) => m.slot === "turn" && m.id === "none")!.load()).default as { slide: boolean; play?: unknown };
  assert.equal(none.slide, false, "reduced motion turns foliate's slide off");
  assert.equal(none.play, undefined);
});

test("there are new modules beyond the defaults, and at least one ships hidden", () => {
  const extra = MODULES.filter((m) => m.id !== "default" && m.id !== "none");
  assert.ok(extra.length >= 2);
  assert.ok(extra.some((m) => m.experimental));
  assert.ok(extra.some((m) => !m.experimental));
});

test("experimental modules are listed only with the labs flag on", () => {
  for (const slot of SLOTS) {
    const all = MODULES.filter((m) => m.slot === slot);
    assert.deepEqual(modulesFor(slot, true), all);
    assert.deepEqual(
      modulesFor(slot, false).map((m) => m.id),
      all.filter((m) => !m.experimental).map((m) => m.id),
    );
  }
  assert.ok(!modulesFor("turn", false).some((m) => m.id === "lift"));
  assert.ok(modulesFor("turn", true).some((m) => m.id === "lift"));
});

test("pick: the choice when allowed, otherwise the default", () => {
  assert.equal(pick("open", "jacket", env()).id, "jacket");
  assert.equal(pick("turn", "fade", env()).id, "fade");
  assert.equal(pick("turn", "none", env()).id, "none");
  assert.equal(pick("turn", undefined, env()).id, "default");
  // An id from a newer app, or one that was removed.
  assert.equal(pick("turn", "page-curl-9", env()).id, "default");
  // A module of another slot isn't a choice for this one.
  assert.equal(pick("turn", "jacket", env()).id, "default");
  // Experimental: only with labs.
  assert.equal(pick("turn", "lift", env()).id, "default");
  assert.equal(pick("turn", "lift", env({ labs: true })).id, "lift");
  assert.equal(pick("shelf", "lamplight", env()).id, "default");
  assert.equal(pick("shelf", "lamplight", env({ labs: true })).id, "lamplight");
});

test("pick: reduced motion and low power fall back to none, whatever was chosen", () => {
  for (const slot of SLOTS) {
    for (const chosen of [undefined, "default", "jacket", "fade", "lift", "lamplight"]) {
      assert.equal(pick(slot, chosen, env({ reducedMotion: true, labs: true })).id, "none");
      assert.equal(pick(slot, chosen, env({ lowPower: true, labs: true })).id, "none");
    }
  }
});

// ---------- The runtime, with this "device" standing in for the browser ----------

const store = new Map<string, string>();
let reduced = false;
const sent: { prefs: Record<string, unknown> }[] = [];
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  },
  matchMedia: (q: string) => ({ matches: q.includes("reduced-motion") && reduced }),
  fetch: async (_url: string, init?: { body?: string }) => {
    if (init?.body) sent.push(JSON.parse(init.body));
    return new Response("{}");
  },
});

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(ok(), "in time");
};

test("runtime: a stored choice is read back, loads in the background, and plays", async () => {
  // As if chosen before a reload: the settings are read from this device first.
  store.set("library:animTurn", JSON.stringify("fade"));
  const prefs = await import("../../web/src/lib/prefs.ts");
  const runtime = await import("../../web/src/animations/runtime.ts");
  prefs.refreshPrefs();
  assert.equal(prefs.getPrefs().animTurn, "fade");
  // Not loaded yet: the default stands in, synchronously.
  assert.equal(runtime.activeId("turn"), "default");
  assert.equal(runtime.animation("turn").slide, true);
  await until(() => runtime.activeId("turn") === "fade");
  assert.equal(runtime.animation("turn").slide, false);
  assert.equal(runtime.activeId("open"), "default");
});

test("runtime: reduced motion and low power turn every slot to none", async () => {
  const runtime = await import("../../web/src/animations/runtime.ts");
  reduced = true;
  for (const slot of SLOTS) assert.equal(runtime.activeId(slot), "none");
  assert.equal(runtime.animation("turn").slide, false);
  reduced = false;
  store.set(runtime.LOW_POWER, "1");
  for (const slot of SLOTS) assert.equal(runtime.activeId(slot), "none");
  store.delete(runtime.LOW_POWER);
  await until(() => runtime.activeId("turn") === "fade");
});

test("runtime: an experimental choice plays only while labs is on", async () => {
  const prefs = await import("../../web/src/lib/prefs.ts");
  const runtime = await import("../../web/src/animations/runtime.ts");
  prefs.setPref("animShelf", "lamplight");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(runtime.activeId("shelf"), "default", "hidden without labs");
  prefs.setPref("labs", true);
  await until(() => runtime.activeId("shelf") === "lamplight");
  prefs.setPref("labs", false);
  await until(() => runtime.activeId("shelf") === "default");
});

test("setPref keeps the choice on this device and sends it to the account", async () => {
  const prefs = await import("../../web/src/lib/prefs.ts");
  prefs.setPref("animOpen", "jacket");
  assert.equal(store.get("library:animOpen"), JSON.stringify("jacket"));
  assert.equal(prefs.getPrefs().animOpen, "jacket");
  await until(() => sent.some((b) => b.prefs.animOpen === "jacket"));
  // A value from another device that isn't valid is ignored when read back.
  store.set("library:labs", JSON.stringify("yes"));
  prefs.refreshPrefs();
  assert.equal(prefs.getPrefs().labs, false);
});
