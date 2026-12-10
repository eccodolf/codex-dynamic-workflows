import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { makeWorkspace, workflowFixture } from "./helpers.mjs";

test("model slots adapt to observed rate limits independently of other models", async () => {
  const { ModelSlots } = await import("../dist/model-slots.js");
  const { ModelTurnError } = await import("../dist/model-failure.js");
  const slots = new ModelSlots(8, 4);
  assert.equal(slots.limit("first"), 4);
  for (let index = 0; index < 4; index++) await slots.run("first", async () => "ok");
  assert.equal(slots.limit("first"), 5);
  await assert.rejects(() => slots.run("first", async () => {
    throw new ModelTurnError({ category: "quota", message: "Rate limit reached (HTTP 429)", action: "Wait" });
  }), /Rate limit/);
  assert.equal(slots.limit("first"), 3);
  assert.equal(slots.limit("second"), 4);
  for (let index = 0; index < 4; index++) await slots.run("first", async () => "ok");
  assert.equal(slots.limit("first"), 4);
});

test("log retention previews stale files and preserves journal outcomes and artifacts", async () => {
  const { pruneRunLogs } = await import("../dist/maintenance.js");
  const workspace = makeWorkspace("wf-retention");
  const engine = new Engine(workspace);
  try {
    const run = engine.createRun({ name: "completed", script: workflowFixture('await artifact.markdown("kept", "Readable"); return 42;') });
    await run.startExecution();
    const log = path.join(run.dir, "live.log");
    const options = { project: workspace, before: new Date(Date.now() + 60_000).toISOString() };
    const plan = pruneRunLogs(engine, options);
    assert.deepEqual(plan.runs.map((entry) => entry.run_id), [run.id]);
    assert.ok(plan.runs[0].bytes > 0);
    assert.ok(fs.existsSync(log));
    fs.appendFileSync(log, "updated\n");
    assert.throws(() => pruneRunLogs(engine, { ...options, confirmation: plan.confirmation }), /stale|does not match/);
    const fresh = pruneRunLogs(engine, options);
    assert.equal(pruneRunLogs(engine, { ...options, confirmation: fresh.confirmation }).removed, 1);
    assert.equal(fs.existsSync(log), false);
    const result = new Engine(workspace).getRun(run.id).snapshot();
    assert.equal(result.result, 42);
    assert.equal(result.artifacts[0].id, "kept");
    assert.equal(result.logsPruned, true);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("portable error exports omit engine stack paths while retaining the diagnostic", async () => {
  const { exportRun } = await import("../dist/run-export.js");
  const workspace = makeWorkspace("wf-portable-error");
  try {
    const engine = new Engine(workspace);
    const run = engine.createRun({ name: "diagnostic", script: workflowFixture('throw new Error("review failed");') });
    await run.startExecution();
    assert.ok(run.snapshot().error.stack);
    const report = exportRun(run, false);
    assert.deepEqual(report.error, { name: "Error", message: "review failed" });
    assert.equal(report.publicOutput, undefined);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
