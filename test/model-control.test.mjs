import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { makeWorkspace, setupStub, stubLogPath, readStubCalls, waitFor, workflowFixture } from "./helpers.mjs";

let workspace;
let engine;
before(() => {
  workspace = makeWorkspace("wf-model-control");
  const binDir = path.join(workspace, ".stub");
  setupStub(binDir);
  const executable = path.join(binDir, "codex-stub.mjs");
  const source = fs.readFileSync(executable, "utf8");
  const anchor = 'const sleep = (ms) => new Promise((r) => setTimeout(r, ms));';
  assert.ok(source.includes(anchor));
  fs.writeFileSync(executable, source.replace(anchor, `
const providerError = stdin.includes("FIXTURE_QUOTA") ? "You have reached your usage limit"
  : stdin.includes("FIXTURE_AUTH") ? "401 Unauthorized: invalid authentication"
  : stdin.includes("FIXTURE_MODEL") ? "The model is not supported on this account"
  : stdin.includes("FIXTURE_TRANSIENT") && logFile && fs.readFileSync(logFile, "utf8")
      .split("\\n").filter((line) => line.includes("FIXTURE_TRANSIENT")).length === 1
    ? "stream disconnected before completion: connection reset" : undefined;
if (providerError) {
  process.stdout.write(JSON.stringify({ type: "turn.failed", error: { message: providerError } }) + "\\n");
  process.exitCode = 1;
} else {
` + anchor).replace('if (outFile && !stdin.includes("NOREPLY")) fs.writeFileSync(outFile, reply, "utf8");',
    'if (outFile && !stdin.includes("NOREPLY")) fs.writeFileSync(outFile, reply, "utf8");\n}'));
  process.env.WF_STUB_LOG = stubLogPath(workspace);
  engine = new Engine(workspace);
});
after(() => {
  delete process.env.WF_STUB_LOG;
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

for (const [marker, category] of [["QUOTA", "quota"], ["AUTH", "authentication"], ["MODEL", "model_unavailable"]]) {
  test("model failure is actionable without repeating " + category, async () => {
    const run = engine.createRun({ name: category, script: workflowFixture('return await agent("reader").ask("FIXTURE_' + marker + '");') });
    await run.startExecution();
    assert.equal(run.meta.status, "stopped");
    assert.equal(run.snapshot().modelFailure.category, category);
    assert.equal(run.snapshot().writeOutcome, "unknown");
    assert.match(run.snapshot().modelFailure.action, /workflow_rerun/);
    assert.equal(readStubCalls(workspace).filter((entry) => entry.prompt.includes("FIXTURE_" + marker)).length, 1);
  });
}

test("a read-only turn retries a transient disconnect once, after releasing permits while paused", async () => {
  const run = engine.createRun({ name: "transient", script: workflowFixture('return await agent("reader", { readOnly: true }).ask("FIXTURE_TRANSIENT");') });
  const pause = () => {
    if (run.snapshot().monitor.agents[0]?.state !== "retrying") return;
    run.events.off("change", pause);
    run.pause();
  };
  run.events.on("change", pause);
  const execution = run.startExecution();
  try {
    await waitFor(() => run.dispatchGate);
    assert.equal(run.sharedAskPool.active, 0);
    assert.equal(readStubCalls(workspace).filter(entry => entry.prompt.includes("FIXTURE_TRANSIENT")).length, 1);
    run.resume();
    await execution;
  } finally {
    if (run.isLive()) run.stop("cleanup");
    await execution;
  }
  assert.equal(run.meta.status, "completed");
  assert.equal(readStubCalls(workspace).filter((entry) => entry.prompt.includes("FIXTURE_TRANSIENT")).length, 2);
});

test("observed costs of a failed ask survive reopening even with no committed result", async () => {
  const run = engine.createRun({ name: "no-result", maxTokens: 2000, script: workflowFixture('return await agent("reader").ask("NOREPLY");') });
  await run.startExecution();
  assert.equal(run.meta.status, "errored");
  const status = new Engine(workspace).getRun(run.id).snapshot();
  assert.equal(status.budget.spent, 1234);
  assert.equal(status.tokens, 1234);
});

test("amending the model can preserve settled work and dispatch remaining steps on the new model", async () => {
  const script = workflowFixture('const before = await agent("before").ask("model-swap-before"); await hole("pause", "park"); return await agent("after").ask("model-swap-after");');
  const original = engine.createRun({ name: "model-swap", model: "old-model", script });
  const execution = original.startExecution();
  try {
    await new Promise((resolve, reject) => {
      const interval = setInterval(() => {
        if (original.meta.status === "waiting_holes") { clearInterval(interval); resolve(); }
        else if (original.meta.status === "errored") { clearInterval(interval); reject(new Error("Fixture failed")); }
      }, 20);
    });
    const updated = engine.amendRun(original, {
      model: "new-model",
      completedSteps: "reuse",
      script: script.replace('await hole("pause", "park");', ""),
    });
    await new Promise((resolve, reject) => {
      const interval = setInterval(() => {
        if (updated.meta.status === "completed") { clearInterval(interval); resolve(); }
        else if (updated.meta.status === "errored") { clearInterval(interval); reject(new Error("Revised fixture failed")); }
      }, 20);
    });
    const calls = readStubCalls(workspace).filter((entry) => entry.prompt.includes("model-swap-"));
    assert.deepEqual(calls.map(({ model }) => model), ["old-model", "new-model"]);
    assert.equal(updated.snapshot().replayedAsks, 1);
  } finally {
    if (original.isLive()) original.stop("test cleanup");
    await execution;
  }
});

test("the observed budget blocks further corrective requests after it is exhausted", async () => {
  const run = engine.createRun({
    name: "budget-corrective", maxTokens: 500,
    script: workflowFixture('interface Verdict { approved: boolean; feedback: string } return await agent("budget").ask<Verdict>("BADJSON budget-corrective");'),
  });
  await run.startExecution();
  assert.equal(run.meta.status, "stopped");
  assert.match(run.meta.stopReason, /budget_exceeded/);
  assert.equal(run.snapshot().budget.spent, 1234);
  assert.equal(readStubCalls(workspace).filter((entry) => entry.prompt.includes("budget-corrective") || entry.prompt.includes("Task (again): BADJSON")).length, 1);
});

test("amending subagent permissions never resumes a session with the old sandbox", async () => {
  const script = workflowFixture('const reader=agent("reader"); await reader.ask("sandbox-boundary-first"); return await hole<number>("approval", "hold");');
  const original = engine.createRun({ name: "sandbox-boundary", sandbox: "workspace-write", script });
  const execution = original.startExecution();
  try {
    for (let tries = 0; tries < 200 && original.meta.status !== "waiting_holes"; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(original.meta.status, "waiting_holes");
    const updated = engine.amendRun(original, {
      sandbox: "read-only",
      script: script.replace('return await hole<number>("approval", "hold");', 'return await reader.ask("sandbox-boundary-next");'),
    });
    for (let tries = 0; tries < 300 && updated.isLive(); tries++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(updated.meta.status, "completed");
    const calls = readStubCalls(workspace).filter((entry) => entry.prompt.includes("sandbox-boundary-"));
    const first = calls.filter((entry) => entry.prompt.includes("sandbox-boundary-first"));
    assert.deepEqual(first.map((entry) => entry.args[entry.args.indexOf("--sandbox") + 1]), ["workspace-write", "read-only"]);
    assert.equal(calls.at(-1).resumed, true);
    assert.notEqual(calls.at(-1).args[2], calls[0].args[2]);
    assert.equal(updated.snapshot().replayedAsks, 0);
  } finally {
    if (original.isLive()) original.stop("test cleanup");
    await execution;
  }
});
