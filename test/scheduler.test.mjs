import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { Pool } from "../dist/util.js";
import { Store } from "../dist/store.js";
import { callTool } from "../dist/tools.js";
import { makeWorkspace, readStubCalls, setupStub, stubLogPath, waitFor, workflowFixture } from "./helpers.mjs";

let workspace;
let engine;
let ctx;
before(() => {
  workspace = makeWorkspace("wf-scheduler");
  const binDir = path.join(workspace, ".stub");
  setupStub(binDir);
  const executable = path.join(binDir, "codex-stub.mjs");
  const source = fs.readFileSync(executable, "utf8");
  fs.writeFileSync(executable, source.replace("emitUsage();", `if (stdin.includes("HOLD_SHARED")) {
    while (!fs.existsSync("shared.release")) await sleep(25);
  }
  emitUsage();`));
  process.env.WF_STUB_LOG = stubLogPath(workspace);
  engine = new Engine(workspace);
  ctx = { engine, store: new Store(workspace) };
});
after(() => {
  delete process.env.WF_STUB_LOG;
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test("parallel asks on one agent resume the same session in order", async () => {
  const run = engine.createRun({ name: "fifo", maxConcurrency: 2, script: `
    const reviewer = agent("reviewer");
    return await Promise.all([reviewer.ask("SLOW fifo-first"), reviewer.ask("fifo-second")]);
  ` });
  await run.startExecution();
  assert.equal(run.meta.status, "completed");
  const calls = readStubCalls(workspace).filter((item) => item.prompt.includes("fifo-"));
  assert.deepEqual(calls.map((item) => item.resumed), [false, true]);
  assert.match(calls[0].prompt, /fifo-first/);
});

test("an escalation releases the only shared slot for another agent", async () => {
  const run = engine.createRun({ name: "escalation-slot", maxConcurrency: 1, script: `
    return await Promise.all([agent("blocked").ask("ESCALATE"), agent("independent").ask("independent-slot")]);
  ` });
  const execution = run.startExecution();
  try {
    await waitFor(() => run.questionsPending.size === 1);
    await waitFor(() => readStubCalls(workspace).some((item) => item.prompt.includes("independent-slot")), { timeoutMs: 1800 });
    const [question] = run.questionsPending.keys();
    run.answerQuestion(question, "96");
    await execution;
    assert.equal(run.meta.status, "completed");
  } finally {
    if (run.isLive()) run.stop("test cleanup");
  }
});

test("changing a live run concurrency keeps the id and persists the new bound", async () => {
  const run = engine.createRun({ name: "retune", maxConcurrency: 1, script: workflowFixture('return await hole("pause", "park");') });
  const execution = run.startExecution();
  try {
    await waitFor(() => run.meta.status === "waiting_holes");
    const result = await callTool(ctx, "workflow_retune", { run_id: run.id, max_concurrency: 3 });
    assert.equal(result.isError, undefined, result.text);
    assert.equal(JSON.parse(result.text).snapshot.id, run.id);
    assert.equal(JSON.parse(result.text).snapshot.maxConcurrency, 3);
    assert.equal(new Engine(workspace).getRun(run.id).meta.maxConcurrency, 3);
  } finally {
    if (run.isLive()) run.stop("test cleanup");
    await execution;
  }
});

test("resizing a pool drains a queue without exceeding the new limit", async () => {
  const pool = new Pool(1);
  const started = [];
  const release = new Map();
  const submit = (id) => pool.run(() => {
    started.push(id);
    return new Promise((resolve) => release.set(id, resolve));
  });
  const tasks = [submit(1), submit(2), submit(3), submit(4)];
  try {
    await waitFor(() => started.length === 1);
    assert.equal(typeof pool.resize, "function");
    pool.resize(3);
    await waitFor(() => started.length === 3);
    pool.resize(1);
    release.get(1)();
    release.get(2)();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(started, [1, 2, 3]);
    release.get(3)();
    await waitFor(() => started.length === 4);
  } finally {
    for (const resolve of release.values()) resolve();
  }
  await Promise.all(tasks);
});

test("queued asks from the old execution cannot start after stop and resume", async () => {
  const run = engine.createRun({ name: "generation", maxConcurrency: 1, script: `
    return await Promise.all([
      agent("generation-first", { readOnly: true }).ask("SLOW first-generation"),
      agent("generation-queued").ask("queued-generation")
    ]);
  ` });
  const pool = run.askPool;
  const submit = pool.run.bind(pool);
  let submissions = 0;
  let release;
  const waitForSlot = new Promise((resolve) => { release = resolve; });
  pool.run = (task) => ++submissions === 2 ? waitForSlot.then(() => submit(task)) : submit(task);
  const execution = run.startExecution();
  try {
    await waitFor(() => readStubCalls(workspace).some((item) => item.prompt.includes("first-generation")));
    run.stop("resume this run");
    await execution;
    run.resume();
    release();
    await waitFor(() => run.meta.status === "completed" && !run.isLive(), { timeoutMs: 12000 });
    const queued = readStubCalls(workspace).filter((item) => item.prompt.includes("queued-generation"));
    assert.equal(queued.length, 1);
  } finally {
    if (run.isLive()) run.stop("test cleanup");
    await execution;
  }
});

test("the engine shares a configured agent cap across concurrent workflows", async () => {
  const limited = new Engine(workspace, { maxActiveAsks: 1 });
  const first = limited.createRun({ name: "shared-first", script: workflowFixture('return await agent("first").ask("HOLD_SHARED shared-first");') });
  const second = limited.createRun({ name: "shared-second", script: workflowFixture('return await agent("second").ask("shared-second");') });
  const execution = first.startExecution();
  await waitFor(() => readStubCalls(workspace).some((item) => item.prompt.includes("shared-first")));
  const queued = second.startExecution();
  try {
    const launchedEarly = await waitFor(
      () => readStubCalls(workspace).some((item) => item.prompt.includes("shared-second")),
      { timeoutMs: 1800 },
    ).catch(() => false);
    assert.equal(launchedEarly, false, "the second workflow must wait for the shared slot");
  } finally {
    fs.writeFileSync(path.join(workspace, "shared.release"), "");
    await Promise.all([execution, queued]);
  }
  assert.equal(first.meta.status, "completed");
  assert.equal(second.meta.status, "completed");
});
