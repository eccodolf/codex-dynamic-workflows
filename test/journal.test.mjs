import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Journal } from "../dist/journal.js";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "wf-journal-"));
}

test("append then reload preserves entries and the cache", () => {
  const dir = tmpDir();
  const j = new Journal(dir);
  j.append({ k: "ask", key: "a|j|1|h", agent: "j", seq: 1, prompt: "p", result: "r", sessionId: "s1", tokens: 10 });
  j.append({ k: "log", line: "hello" });
  j.append({ k: "status", status: "completed" });
  j.close();
  const j2 = new Journal(dir);
  assert.equal(j2.get("a|j|1|h").result, "r");
  assert.equal(j2.all().length, 3);
  const log = j2.all().find((e) => e.k === "log");
  assert.equal(log.line, "hello");
});

test("a 0.9.0 journal loads without manufacturing visit ownership or branch outcomes", () => {
  const dir = tmpDir();
  const file = path.join(dir, "journal.jsonl");
  fs.copyFileSync(new URL("./fixtures/journal-0.9.0.jsonl", import.meta.url), file);
  const journal = new Journal(dir, true);
  assert.deepEqual(journal.all()[1], { k: "phase", name: "Review", seq: 0, loop: 13, iteration: 1 });
  const answer = journal.get("a2|reviewer|1|sample");
  assert.equal(answer.result, "ok");
  assert.equal(answer.visitId, undefined);
});

test("a torn final line is tolerated on load", () => {
  const dir = tmpDir();
  const j = new Journal(dir);
  j.append({ k: "log", line: "one" });
  j.close();
  fs.appendFileSync(path.join(dir, "journal.jsonl"), '{"k":"ask","key":"tor');
  const j2 = new Journal(dir);
  assert.equal(j2.all().length, 1);
  assert.equal(j2.get("tor"), undefined);
});

test("another append after an unterminated record survives a reload", () => {
  for (const [tail, expected] of [
    ['{"k":"log","line":"torn', ["one", "two"]],
    ['{"k":"log","line":"complete"}', ["one", "complete", "two"]],
  ]) {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, "journal.jsonl"), '{"k":"log","line":"one"}\n' + tail);
    const writer = new Journal(dir, false, false);
    writer.append({ k: "log", line: "two" });
    writer.close();

    assert.deepEqual(new Journal(dir, true).all().map((entry) => entry.line), expected);
  }
});

test("loadCache imports settled work from another run's journal", () => {
  const dir = tmpDir();
  const j = new Journal(dir);
  j.append({ k: "ask", key: "k1", agent: "a", seq: 1, prompt: "p", result: { v: 1 } });
  j.append({ k: "run", key: "k2", cmd: "ls", args: [], result: { exitCode: 0, stdout: "", stderr: "" } });
  j.append({ k: "log", line: "not cacheable" });
  j.close();
  const cache = Journal.loadCache(dir);
  assert.equal(cache.size, 2);
  assert.deepEqual(cache.get("k1").result, { v: 1 });
  assert.ok(!cache.has("log"));
});

test("loadCache on a missing directory yields an empty map", () => {
  assert.equal(Journal.loadCache(path.join(tmpDir(), "nope")).size, 0);
});

test("re-appending the same key keeps the latest entry", () => {
  const dir = tmpDir();
  const j = new Journal(dir);
  j.append({ k: "ask", key: "k", agent: "a", seq: 1, prompt: "p", result: "first" });
  j.append({ k: "ask", key: "k", agent: "a", seq: 1, prompt: "p", result: "second" });
  assert.equal(j.get("k").result, "second");
});
