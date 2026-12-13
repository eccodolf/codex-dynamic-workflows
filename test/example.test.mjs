import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { compileWorkflow, formatDiagnostics } from "../dist/compiler.js";
import { Engine } from "../dist/engine.js";
import { makeWorkspace, readStubCalls, setupStub, stubLogPath, waitRun } from "./helpers.mjs";

test("the documented Git review example compiles and makes its command visible", () => {
  const script = fs.readFileSync(new URL("../examples/review-changes.ts", import.meta.url), "utf8");
  const result = compileWorkflow("review-changes.ts", script, "run");
  assert.equal(result.ok, true, formatDiagnostics(result.diagnostics));
  assert.deepEqual(result.commands, ["npm"]);
  assert.deepEqual(result.phases, ["Collect changes", "Review", "Verify"]);
});

function tournament(t) {
  const script = fs.readFileSync(new URL("../examples/tournament.ts", import.meta.url), "utf8");
  const ws = makeWorkspace("wf-tournament");
  const old = { ...process.env };
  setupStub(path.join(ws, ".stub"));
  process.env.WF_STUB_LOG = stubLogPath(ws);
  t.after(() => {
    for (const key of ["CODEX_BIN", "WF_STUB_LOG"]) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const engine = new Engine(ws);
  const play = async (items, task = "Reduce build time") => {
    const run = engine.createRun({ name: "tournament", script, args: { task, items }, worldCommands: "deny" });
    await run.startExecution();
    return run;
  };
  return { ws, engine, play };
}

test("the treesearch tournament preserves seeds, advances byes and replays the bracket", async t => {
  const { ws, engine, play } = tournament(t);
  for (const [count, expectedMatches, byes] of [
    [2, [1], [undefined]],
    [3, [1, 1], [3, undefined]],
    [5, [2, 1, 1], [5, 5, undefined]],
  ]) {
    const items = ["Cache", "Batch", "Split", "Defer", "Reuse"].slice(0, count);
    const before = readStubCalls(ws).length;
    const run = await play(items);
    const snap = run.snapshot();
    assert.equal(snap.status, "completed", JSON.stringify(snap.error));
    const rounds = snap.reports.filter(r => r.tag === "bracket").map(r => r.item);
    assert.deepEqual(rounds.map(r => r.matches.length), expectedMatches);
    assert.deepEqual(rounds.map(r => r.bye), byes);
    const matches = rounds.flatMap(r => r.matches);
    assert.equal(matches.length, count - 1);
    assert.ok(matches.every(m => m.rationale.trim()));
    assert.equal(snap.result.winner, 2);
    assert.match(snap.result.result, /Batch/);
    assert.equal(snap.result.verification.approved, true);
    const calls = readStubCalls(ws).slice(before);
    assert.equal(calls.length, count + matches.length + 1);
    assert.ok(calls.every(c => c.args[2] === "read-only"));
    if (count === 5) {
      assert.deepEqual(matches.map(m => [m.A, m.B, m.winner]), [[1, 2, 2], [3, 4, 4], [2, 4, 2], [2, 5, 2]]);
      const replay = engine.amendRun(run, {});
      assert.equal(await waitRun(replay), "completed");
      assert.equal(replay.snapshot().replayedAsks, calls.length);
      assert.deepEqual(replay.snapshot().reports, snap.reports);
      assert.equal(readStubCalls(ws).length, before + calls.length);
    }
  }
});

test("the tournament stops when the independent verifier rejects the winner", async t => {
  const { play } = tournament(t);
  const run = await play(["Cache", "Batch"], "REJECT_ALWAYS");
  const snap = run.snapshot();
  assert.equal(snap.status, "errored");
  assert.match(snap.error.message, /Verification failed: missing tests/);
  assert.equal(snap.reports.find(r => r.tag === "verification").item.approved, false);
});

test("the tournament stops on an invalid winner or blank rationale", async t => {
  const { play } = tournament(t);
  for (const [task, error] of [["INVALID_WINNER", /winner/], ["EMPTY_REASON", /rationale/]]) {
    const run = await play(["Cache", "Batch"], task);
    const snap = run.snapshot();
    assert.equal(snap.status, "errored");
    assert.match(snap.error.message, error);
    assert.ok(!snap.reports.some(r => r.tag === "verification"));
  }
});

test("the minimum package Node version matches the oldest CI runner", () => {
  const read = (file) => fs.readFileSync(new URL("../" + file, import.meta.url), "utf8");
  const packageNode = JSON.parse(read("package.json")).engines.node;
  const lockNode = JSON.parse(read("package-lock.json")).packages[""].engines.node;
  const matrix = read(".github/workflows/ci.yml").match(/node: \[(\d+),/);
  assert.ok(matrix);
  assert.equal(packageNode, ">=" + matrix[1]);
  assert.equal(lockNode, packageNode);
});
