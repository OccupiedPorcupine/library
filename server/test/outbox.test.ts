import assert from "node:assert/strict";
import test from "node:test";
import { enqueue, outcomeOf, pendingAnnotationIds, type Op, type Queued } from "../../web/src/lib/outboxRules.ts";

const T = (n: number) => new Date(Date.UTC(2026, 11, 3, 8, 0, n)).toISOString();
const run = (ops: Op[]): Queued[] => ops.reduce<Queued[]>((q, o) => enqueue(q, o), []);
const prog = (bookId: string, p: number, s: number): Op => ({ kind: "progress", bookId, progress: p, locator: `page:${s}`, at: T(s) });
const create = (id: string, s: number, extra = {}): Op => ({ kind: "ann-create", bookId: "b", id, body: { kind: "highlight", locator: "page:1", ...extra }, at: T(s) });

test("progress folds to the latest per book and keeps other books' order", () => {
  const q = run([prog("a", 0.1, 1), prog("b", 0.2, 2), prog("a", 0.3, 3)]);
  assert.deepEqual(q.map((o) => o.kind === "progress" && [o.bookId, o.progress]), [["b", 0.2], ["a", 0.3]]);
});

test("order of different changes is kept", () => {
  const q = run([create("n1", 1), prog("b", 0.5, 2), { kind: "shelves", bookId: "b", shelfIds: ["s1"], at: T(3) }, create("n2", 4)]);
  assert.deepEqual(q.map((o) => o.kind), ["ann-create", "progress", "shelves", "ann-create"]);
});

test("an edit to something not yet sent is folded into its creation", () => {
  const q = run([create("n1", 1, { color: "yellow" }), { kind: "ann-update", bookId: "b", id: "n1", patch: { note: "hi", color: "green" }, at: T(2) }]);
  assert.equal(q.length, 1);
  const c = q[0]!;
  assert.equal(c.kind === "ann-create" && c.body.note, "hi");
  assert.equal(c.kind === "ann-create" && c.body.color, "green");
});

test("edits of a sent item fold together; the newest field and time win", () => {
  const q = run([
    { kind: "ann-update", bookId: "b", id: "old", patch: { note: "one" }, at: T(1) },
    { kind: "ann-update", bookId: "b", id: "old", patch: { color: "pink" }, at: T(2) },
    { kind: "ann-update", bookId: "b", id: "old", patch: { note: "two" }, at: T(3) },
  ]);
  assert.equal(q.length, 1);
  const u = q[0]!;
  assert.deepEqual(u.kind === "ann-update" && u.patch, { note: "two", color: "pink" });
  assert.equal(u.kind === "ann-update" && u.at, T(3));
});

test("made and deleted offline sends nothing; deleting a sent item drops its queued edits", () => {
  assert.deepEqual(run([create("n1", 1), { kind: "ann-update", bookId: "b", id: "n1", patch: { note: "x" }, at: T(2) }, { kind: "ann-delete", bookId: "b", id: "n1", at: T(3) }]), []);
  const q = run([{ kind: "ann-update", bookId: "b", id: "old", patch: { note: "x" }, at: T(1) }, prog("b", 0.4, 2), { kind: "ann-delete", bookId: "b", id: "old", at: T(3) }]);
  assert.deepEqual(q.map((o) => o.kind), ["progress", "ann-delete"]);
});

test("folding keeps stored places and does not change the input queue", () => {
  const before: Queued[] = [{ ...create("n1", 1), seq: 7 }, { ...prog("b", 0.1, 2), seq: 8 }];
  const frozen = JSON.stringify(before);
  const after = enqueue(before, { kind: "ann-update", bookId: "b", id: "n1", patch: { note: "x" }, at: T(3) });
  assert.equal(JSON.stringify(before), frozen);
  assert.deepEqual(after.map((o) => o.seq), [7, 8]);
});

test("what happens after a request", () => {
  assert.equal(outcomeOf(204), "done");
  assert.equal(outcomeOf(null), "retry-later");
  assert.equal(outcomeOf(502), "retry-later");
  assert.equal(outcomeOf(429), "retry-later");
  assert.equal(outcomeOf(401), "wait-for-sign-in");
  assert.equal(outcomeOf(404), "drop");
  assert.equal(outcomeOf(400), "drop");
});

test("ids with queued changes", () => {
  const q = run([create("n1", 1), { kind: "ann-delete", bookId: "b", id: "old", at: T(2) }, prog("b", 0.1, 3)]);
  assert.deepEqual([...pendingAnnotationIds(q)].sort(), ["n1", "old"]);
});

test("display settings fold to the latest value per setting (#19)", () => {
  const q = run([
    { kind: "pref", key: "theme", value: "dark", at: T(1) },
    { kind: "pref", key: "dimByProgress", value: false, at: T(2) },
    { kind: "pref", key: "theme", value: "light", at: T(3) },
  ]);
  assert.deepEqual(q.map((o) => o.kind === "pref" && [o.key, o.value]), [["dimByProgress", false], ["theme", "light"]]);
});
