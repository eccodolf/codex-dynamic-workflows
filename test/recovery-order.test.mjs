import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { sha256 } from "../dist/util.js";
import { makeWorkspace, waitFor, workflowFixture } from "./helpers.mjs";

let workspace;
let engine;
before(() => {
  workspace = makeWorkspace("wf-replay-order");
  engine = new Engine(workspace);
});
after(() => {
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test("replay preserves the recorded winner of concurrent world steps", async () => {
  const script = `
    const slow = world.run("node", ["-e", "const fs=require('node:fs');const t=setInterval(()=>{if(fs.existsSync('race.release')){clearInterval(t);process.stdout.write('slow')}},25)"]);
    const fast = (async () => {
      await files.read("src/a.ts");
      return await world.run("node", ["-e", "process.stdout.write('fast')"]);
    })();
    const release = fast.then(() => world.run("node", ["-e", "require('node:fs').writeFileSync('race.release','')"]));
    const winner = await Promise.race([slow, fast]);
    await Promise.all([slow, fast, release]);
    report(winner.stdout);
    await hole("approval", "test replay");
    return winner.stdout;
  `;
  const run = engine.createRun({ name: "order", script });
  const execution = run.startExecution();
  try {
    await waitFor(() => run.meta.status === "waiting_holes");
    assert.equal(run.snapshot().reports[0].item, "fast");
    assert.equal(run.fillHole("approval", "return;").ok, true);
    await waitFor(() => run.meta.status === "completed" && !run.isLive());
    assert.equal(run.snapshot().result, "fast");
  } finally {
    if (run.isLive()) run.stop("test cleanup");
    await execution;
  }
});

test("reopening a published hole fill recovers an interrupted commit", async () => {
  const script = workflowFixture('return await hole<number>("approval", "test recovery");');
  const after = workflowFixture('return await hole<number>("approval", "test recovery", async () => { return 42; });');
  const run = engine.createRun({ name: "recover-fill", script });
  const execution = run.startExecution();
  await waitFor(() => run.meta.status === "waiting_holes");
  run.stop("test host exit");
  await execution;
  const metaFile = path.join(run.dir, "meta.json");
  const journal = path.join(run.dir, "journal.jsonl");
  fs.writeFileSync(metaFile, JSON.stringify({ ...run.meta, status: "waiting_holes" }), "utf8");
  fs.appendFileSync(journal, JSON.stringify({
    k: "hole_fill_started", id: "hole#recovery", name: "approval",
    beforeDigest: sha256(script), afterDigest: sha256(after),
  }) + "\n");
  fs.writeFileSync(run.meta.scriptPath, after, "utf8");
  const reopened = new Engine(workspace).getRun(run.id);
  assert.deepEqual(reopened.snapshot().holes, []);
  assert.equal(reopened.snapshot().execution, "interrupted");
  reopened.resume();
  await waitFor(() => reopened.meta.status === "completed" && !reopened.isLive());
  assert.equal(reopened.snapshot().result, 42);
});

test("workspace reads refresh after a command changes the file and remain correct on replay", async () => {
  const script = workflowFixture(`
    const before = await files.read("src/a.ts");
    await world.run("node", ["-e", "require('node:fs').writeFileSync('src/a.ts', 'new data')"]);
    const after = await files.read("src/a.ts");
    return [before, after];
  `);
  const run = engine.createRun({ name: "read-epochs", script });
  await run.startExecution();
  assert.match(run.snapshot().result[0], /export const a/);
  assert.equal(run.snapshot().result[1], "new data");
  const amended = engine.amendRun(run, { name: "replayed read epochs" });
  await waitFor(() => amended.meta.status === "completed" && !amended.isLive());
  assert.deepEqual(amended.snapshot().result, run.snapshot().result);
});

test("host command preparation is not part of the script's synchronous budget", async () => {
  const script = workflowFixture('const check = await world.run("node", ["--version"]); return check.exitCode;');
  const run = engine.createRun({ name: "slow host I/O", script });
  const append = run.journal.append.bind(run.journal);
  run.journal.append = (entry) => {
    if (entry.k === "run_started") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
    append(entry);
  };
  await run.startExecution();
  assert.equal(run.meta.status, "completed", JSON.stringify(run.snapshot().error));
  assert.equal(run.snapshot().result, 0);
});

test("a failed command may still change the context of following reads", async () => {
  const { CAPS } = await import("../dist/world.js");
  const original = CAPS.output;
  CAPS.output = 64;
  fs.writeFileSync(path.join(workspace, "src", "a.ts"), "before failure");
  try {
    const run = engine.createRun({ name: "failed world epoch", script: workflowFixture(`
      const before = await files.read("src/a.ts");
      try { await world.run("node", ["-e", "require('node:fs').writeFileSync('src/a.ts','after failure'); console.log('x'.repeat(1000))"]); }
      catch { /* The output cap says nothing about whether the command changed the project. */ }
      return [before, await files.read("src/a.ts")];
    `) });
    await run.startExecution();
    assert.deepEqual(run.snapshot().result, ["before failure", "after failure"]);
    const revised = engine.amendRun(run, { name: "repeat failed epoch" });
    await waitFor(() => revised.meta.status === "completed" && !revised.isLive());
    assert.deepEqual(revised.snapshot().result, run.snapshot().result);
  } finally {
    CAPS.output = original;
  }
});
