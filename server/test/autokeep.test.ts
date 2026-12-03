import assert from "node:assert/strict";
import test from "node:test";
import { CONTINUE_LIMIT, continueReading, plan, wanted, type AutoBook } from "../../web/src/lib/autoKeepRules.ts";

const book = (id: string, progress = 0, over: Partial<AutoBook> = {}): AutoBook => ({ id, progress, finishedAt: null, progressUpdatedAt: null, readable: true, ...over });
const T = (n: number) => new Date(Date.UTC(2026, 11, n)).toISOString();

test("continue reading: started, unfinished, readable, newest first, capped", () => {
  const books = [
    book("a", 0.2, { progressUpdatedAt: T(1) }),
    book("b", 0.5, { progressUpdatedAt: T(3) }),
    book("unread", 0),
    book("done", 1, { finishedAt: T(2) }),
    book("flagged", 0.4, { finishedAt: T(2) }),
    book("nofile", 0.3, { readable: false }),
    book("a", 0.2, { progressUpdatedAt: T(1) }),
  ];
  assert.deepEqual(continueReading(books).map((b) => b.id), ["b", "a"]);
  const many = Array.from({ length: 30 }, (_, i) => book(`b${i}`, 0.5, { progressUpdatedAt: T(1 + (i % 28)) }));
  assert.equal(continueReading(many).length, CONTINUE_LIMIT);
});

test("wanted: books on marked shelves plus the continue row when that is on", () => {
  const books = [book("a"), book("b"), book("c", 0.5, { progressUpdatedAt: T(2) })];
  const shelves = [{ id: "s1", bookIds: ["a", "ghost"] }, { id: "s2", bookIds: ["b"] }];
  assert.deepEqual([...wanted(books, shelves, { keepReading: false, shelves: ["s1"] })], ["a"]);
  assert.deepEqual([...wanted(books, shelves, { keepReading: true, shelves: ["s1"] })].sort(), ["a", "c"]);
  assert.deepEqual([...wanted(books, shelves, { keepReading: false, shelves: [] })], []);
});

test("plan: adds what is missing, removes only automatic picks that no longer qualify", () => {
  const books = [book("a"), book("b"), book("c", 0.5, { progressUpdatedAt: T(2) }), book("d")];
  const shelves = [{ id: "s1", bookIds: ["a", "b"] }];
  const kept = new Map<string, "manual" | "auto">([["b", "auto"], ["old", "auto"], ["mine", "manual"], ["d", "manual"]]);
  const p = plan(books, shelves, { keepReading: true, shelves: ["s1"] }, kept, new Set(["c"]));
  // a is wanted and missing; b is already there; c is already downloading; "old" is an automatic pick no longer wanted.
  // "mine" and "d" were kept by hand, so they stay whatever the rules say.
  assert.deepEqual(p, { add: ["a"], remove: ["old"] });
});

test("plan: turning the rules off drops only the automatic ones", () => {
  const kept = new Map<string, "manual" | "auto">([["a", "auto"], ["m", "manual"]]);
  assert.deepEqual(plan([book("a"), book("m")], [{ id: "s1", bookIds: ["a"] }], { keepReading: false, shelves: [] }, kept), { add: [], remove: ["a"] });
});
