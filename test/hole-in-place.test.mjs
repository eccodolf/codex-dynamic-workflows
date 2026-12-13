import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { waitFor, workflowFixture } from "./helpers.mjs";

function createWorkspace(t) {
  const temp = fs.realpathSync(os.tmpdir());
  const workspace = fs.mkdtempSync(path.join(temp, "wf-hole-in-place-"));
  const engine = new Engine(workspace);
  t.after(() => {
    for (const run of engine.runs.values()) run.journal.close();
    const resolved = fs.realpathSync(workspace);
    assert.equal(path.dirname(resolved), temp);
    assert.match(path.basename(resolved), /^wf-hole-in-place-/);
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  return { workspace, engine };
}

test("filling a pending hole uses local bindings without restarting a live command", async (t) => {
  const { workspace, engine } = createWorkspace(t);
  const command = 'const fs = require("node:fs");' +
    'fs.appendFileSync("started", "x");' +
    'const poll = setInterval(() => {' +
    '  if (fs.existsSync("continue")) { clearInterval(poll); process.stdout.write("untouched"); }' +
    '}, 10);';
  const started = path.join(workspace, "started");
  const release = path.join(workspace, "continue");
  const run = engine.createRun({ name: "live hole", script: workflowFixture(`
const localBinding = 21;
const command = world.run("node", ["-e", ${JSON.stringify(command)}], { timeoutMs: 10000 });
const value = await hole<number>("local value", "Use the binding");
return { value, child: (await command).stdout };
`) });
  const execution = run.startExecution();
  let filled;
  try {
    await waitFor(() => fs.existsSync(started) && run.holesPending.size === 1);
    run.pause();
    assert.equal(run.meta.pauseState, "pausing");
    filled = run.fillHole("local value", "return localBinding * 2;");
  } finally {
    fs.writeFileSync(release, "");
  }
  await execution;

  assert.deepEqual(filled, { ok: true, restarted: false });
  assert.equal(run.meta.status, "completed");
  assert.equal(run.meta.pauseState, undefined);
  assert.deepEqual(run.snapshot().result, { value: 42, child: "untouched" });
  assert.equal(fs.readFileSync(started, "utf8"), "x");
  assert.equal(run.journal.all().filter((entry) => entry.k === "status" && entry.status === "running").length, 1);
});

test("a cold fill keeps the queue paused and stop releases it without starting a command", async (t) => {
  const { workspace, engine } = createWorkspace(t);
  const run = engine.createRun({ name: "cold pause", script: workflowFixture(`
    await world.run("node", ["--version"]);
    await hole("gate", "hold");
    return await world.run("node", ["--version"]);
  `) });
  assert.throws(() => run.pause(), /awaiting_confirmation/);
  await run.startExecution();
  run.pause();
  const reopened = new Engine(workspace).getRun(run.id);
  assert.equal(reopened.meta.status, "waiting_holes");
  assert.equal(reopened.meta.pauseState, "paused");
  assert.deepEqual(reopened.fillHole("gate", "return 1;"), { ok: true, restarted: true });
  await waitFor(() => reopened.dispatchGate);
  assert.equal(reopened.journal.all().filter(entry => entry.k === "run_started").length, 1);
  reopened.stop("cancel pause");
  assert.throws(() => reopened.pause(), /stopping|stopped/);
  await waitFor(() => !reopened.isLive());
  assert.equal(reopened.meta.pauseState, undefined);
  assert.equal(reopened.meta.status, "stopped");
  assert.equal(reopened.journal.all().filter(entry => entry.k === "run_started").length, 1);
  reopened.resume();
  await waitFor(() => !reopened.isLive());
  assert.equal(reopened.meta.status, "completed");
  assert.equal(reopened.journal.all().filter(entry => entry.k === "run_started").length, 2);
});

test("a failed hole commit restores the original source and can be retried", async (t) => {
  const { engine } = createWorkspace(t);
  const script = workflowFixture('return await hole<number>("pending", "fill");');
  const run = engine.createRun({ name: "failed hole commit", script });
  await run.startExecution();
  assert.equal(run.meta.status, "waiting_holes");
  const originalDigest = run.meta.scriptDigest;
  const append = run.journal.append.bind(run.journal);
  run.journal.append = (entry) => {
    if (entry.k === "hole_filled") {
      run.journal.append = append;
      throw Object.assign(new Error("injected hole commit failure"), { code: "EIO" });
    }
    append(entry);
  };

  assert.throws(() => run.fillHole("pending", "return 42;"), { code: "EIO" });
  assert.equal(fs.readFileSync(run.meta.scriptPath, "utf8"), script);
  assert.equal(run.meta.scriptDigest, originalDigest);
  assert.equal(run.snapshot().holes[0]?.name, "pending");

  assert.deepEqual(run.fillHole("pending", "return 42;"), { ok: true, restarted: true });
  await waitFor(() => run.meta.status === "completed");
  assert.equal(run.snapshot().result, 42);
});

test("a live fill reads and writes the bindings of every occurrence", async (t) => {
  const { workspace, engine } = createWorkspace(t);
  const command = 'const fs = require("node:fs"); const poll = setInterval(() => {' +
    'if (fs.existsSync("continue")) clearInterval(poll); }, 10);';
  const release = path.join(workspace, "continue");
  const run = engine.createRun({ name: "repeated hole", script: workflowFixture(`
const child = world.run("node", ["-e", ${JSON.stringify(command)}]);
function noReceiver(this: void) { "use strict"; return this === undefined; }
const solve = async (seed: number) => {
  let local = seed;
  const value = await hole<number>("many", "Fill every occurrence");
  return { value, local };
};
const first = solve(21);
const second = solve(7);
const results = [await first, await second, await solve(3)];
await child;
return results;
`) });
  const execution = run.startExecution();
  try {
    await waitFor(() => run.holesPending.size === 1);
    assert.deepEqual(run.fillHole("many", "local *= 2; report(local); return noReceiver() ? local : -1;"), { ok: true, restarted: false });
  } finally {
    fs.writeFileSync(release, "");
  }
  await execution;
  assert.equal(run.meta.status, "completed");
  assert.deepEqual(run.snapshot().result, [
    { value: 42, local: 42 }, { value: 14, local: 14 }, { value: 6, local: 6 },
  ]);
  const visits = run.snapshot().phaseInstances;
  assert.equal(new Set(visits.map(v => v.visitId)).size, 3);
  assert.deepEqual(run.journal.all().filter(e => e.k === "report").map(e => e.visitId), visits.map(v => v.visitId));
});
