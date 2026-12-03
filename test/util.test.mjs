import { test } from "node:test";
import assert from "node:assert/strict";
import { extractJson, Pool, Deferred, truncate, sha256, shortHash, newId, clamp } from "../dist/util.js";

test("extractJson parses plain JSON objects and arrays", () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson("  [1,2]  "), [1, 2]);
});

test("extractJson strips markdown fences", () => {
  assert.deepEqual(extractJson("```json\n{\"a\": {\"b\": \"}\"}}\n```"), { a: { b: "}" } });
});

test("extractJson finds the first balanced object inside prose", () => {
  assert.deepEqual(extractJson('Here you go:\n{"x": "has \\" quotes and { braces }", "y": 2}\nthanks!'), {
    x: 'has " quotes and { braces }',
    y: 2,
  });
});

test("extractJson returns undefined on non-JSON text", () => {
  assert.equal(extractJson("no json here"), undefined);
  assert.equal(extractJson(""), undefined);
  assert.equal(extractJson("{ broken"), undefined);
});

test("sha256 and shortHash are stable and shortHash truncates", () => {
  assert.equal(sha256("abc").length, 64);
  assert.equal(sha256("abc"), sha256("abc"));
  assert.notEqual(sha256("abc"), sha256("abd"));
  assert.equal(shortHash("abc", 8).length, 8);
});

test("newId is unique and prefixed", () => {
  const a = newId("wf");
  const b = newId("wf");
  assert.ok(a.startsWith("wf-"));
  assert.notEqual(a, b);
});

test("clamp constrains to the range", () => {
  assert.equal(clamp(5, 1, 3), 3);
  assert.equal(clamp(-5, 1, 3), 1);
  assert.equal(clamp(2, 1, 3), 2);
});

test("truncate marks truncated tails", () => {
  assert.equal(truncate("abc", 5), "abc");
  assert.equal(truncate("abcdefgh", 5), "abcde…[+3 chars]");
});

test("Pool limits concurrency", async () => {
  const pool = new Pool(2);
  let active = 0;
  let peak = 0;
  const task = async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 30));
    active--;
    return active;
  };
  const results = await Promise.all(Array.from({ length: 6 }, () => pool.run(task)));
  assert.equal(peak, 2);
  assert.equal(results.length, 6);
});

test("Pool releases slots on rejection", async () => {
  const pool = new Pool(1);
  const first = pool.run(async () => {
    throw new Error("boom");
  });
  await assert.rejects(first, /boom/);
  const second = await pool.run(async () => "ok");
  assert.equal(second, "ok");
});

test("Deferred settles once and pre-attaches a rejection handler", async () => {
  const d = new Deferred();
  d.resolve(1);
  d.resolve(2);
  assert.equal(await d.promise, 1);
  const d2 = new Deferred();
  d2.reject(new Error("x"));
  d2.reject(new Error("y"));
  await assert.rejects(d2.promise, /x/);
});
