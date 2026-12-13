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

test("pause drains active asks, yields slots and resumes the same live queue", async () => {
  const limited = new Engine(workspace, { maxActiveAsks: 1, adaptiveModelSlots: true });
  const run = limited.createRun({ name: "pause", maxConcurrency: 1, script: `
    return await Promise.all([agent("A").ask("WRITE_THEN_WAIT pause-A"), agent("B").ask("pause-B")]);
  ` });
  const args = { run_id: run.id };
  const execution = run.startExecution();
  try {
    await waitFor(() => fs.existsSync(path.join(workspace, "writes.txt")));
    const response = await callTool({ ...ctx, engine: limited }, "workflow_pause", args);
    assert.equal(response.isError, undefined, response.text);
    assert.equal(JSON.parse(response.text).snapshot.pauseState, "pausing");
    run.resume();
    assert.equal(run.meta.pauseState, undefined, "a live writable turn can continue without replay");
    run.pause();
    fs.writeFileSync(path.join(workspace, "release-reply"), "");
    await waitFor(() => run.meta.pauseState === "paused");
    assert.equal(new Engine(workspace).getRun(run.id).snapshot().pauseState, "paused");
    assert.equal(readStubCalls(workspace).length, 1);
    const other = limited.createRun({ name: "other", script: workflowFixture('return await agent().ask("other-run");') });
    await other.startExecution();
    assert.equal(other.meta.status, "completed");
    assert.deepEqual(readStubCalls(workspace).map(c => c.prompt.includes("other-run")), [false, true]);
    const resumed = await callTool({ ...ctx, engine: limited }, "workflow_resume", args);
    assert.equal(resumed.isError, undefined, resumed.text);
    await execution;
    assert.equal(run.meta.status, "completed");
    assert.equal(run.meta.pauseState, undefined);
    assert.equal(run.snapshot().replayedAsks, 0);
    assert.equal(readStubCalls(workspace).filter(c => c.prompt.includes("pause-")).length, 2);
    assert.equal(fs.readFileSync(path.join(workspace, "writes.txt"), "utf8"), "edit\n");
  } finally {
    if (run.isLive()) run.stop("cleanup");
    await execution;
  }
});

test("stopping at a paused writable correction cannot repeat the original edits", async () => {
  const ws = makeWorkspace("wf-paused-correction");
  const owner = new Engine(ws);
  const run = owner.createRun({ name: "typed edit", sandbox: "workspace-write", script: workflowFixture(`
    interface Verdict { approved: boolean; feedback: string }
    return await agent("writer").ask<Verdict>("BADJSON WRITE_THEN_WAIT");
  `) });
  const edit = path.join(ws, "writes.txt");
  const execution = run.startExecution();
  try {
    await waitFor(() => fs.existsSync(edit));
    run.pause();
    fs.writeFileSync(path.join(ws, "release-reply"), "");
    await waitFor(() => run.dispatchGate);
    run.stop("stop before correction");
    await execution;
    const restored = new Engine(ws).getRun(run.id);
    assert.equal(restored.snapshot().writeOutcome, "unknown");
    assert.throws(() => restored.resume(), /unknown/);
    assert.throws(() => owner.amendRun(restored, { name: "retry edit" }), /unknown/);
    assert.equal(fs.readFileSync(edit, "utf8"), "edit\n");
  } finally {
    if (run.isLive()) run.stop("cleanup");
    await execution;
    run.journal.close();
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("a slow launcher probe holds no agent permits when paused", async () => {
  const limited = new Engine(workspace, { maxActiveAsks: 1, adaptiveModelSlots: true });
  const run = limited.createRun({ name: "slow probe", script: workflowFixture('return await agent().ask("slow-probe");') });
  let release;
  run.prepareRuntime = () => new Promise(resolve => { release = resolve; });
  const execution = run.startExecution();
  try {
    await waitFor(() => release);
    run.pause();
    assert.equal(run.meta.pauseState, "paused");
    assert.equal(limited.sharedAskPool.active, 0);
    assert.equal(run.askPool.active, 0);
    const other = limited.createRun({ name: "independent", script: workflowFixture('return await agent().ask("other-probe");') });
    await other.startExecution();
    assert.equal(other.meta.status, "completed");
  } finally {
    run.stop("cleanup");
    release?.();
    await execution;
  }
});

test("a pause while waiting for the shared slot prevents launch and survives retuning", async () => {
  const limited = new Engine(workspace, { maxActiveAsks: 1 });
  const run = limited.createRun({ name: "shared pause", script: workflowFixture('return await agent().ask("shared-pause");') });
  let release;
  const blocker = limited.sharedAskPool.run(() => new Promise(resolve => { release = resolve; }));
  const execution = run.startExecution();
  try {
    await waitFor(() => limited.sharedAskPool.queue.length);
    run.pause();
    assert.equal(run.meta.pauseState, "paused");
    run.setMaxConcurrency(4);
    await waitFor(() => run.dispatchGate);
    assert.equal(run.askPool.active, 0);
    assert.equal(limited.sharedAskPool.queue.length, 0);
    release();
    await blocker;
    await waitFor(() => run.dispatchGate);
    assert.equal(limited.sharedAskPool.active, 0);
    assert.equal(readStubCalls(workspace).some(c => c.prompt.includes("shared-pause")), false);
    run.resume();
    await execution;
    assert.equal(run.meta.status, "completed");
    assert.equal(readStubCalls(workspace).filter(c => c.prompt.includes("shared-pause")).length, 1);
  } finally {
    release?.();
    if (run.isLive()) run.stop("cleanup");
    await execution;
  }
});

test("a paused reader releases its run and model permits while the shared pool is busy", async () => {
  const limited = new Engine(workspace, { maxActiveAsks: 1, adaptiveModelSlots: true });
  const run = limited.createRun({ name: "reader", script: workflowFixture('return await agent("reader", { readOnly: true }).ask("paused-reader");') });
  let release;
  const blocker = limited.sharedAskPool.run(() => new Promise(resolve => { release = resolve; }));
  const execution = run.startExecution();
  try {
    await waitFor(() => limited.sharedAskPool.queue.length);
    run.pause();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(run.askPool.active, 0);
    assert.equal(limited.modelSlots.models.get("(default)").pool.active, 0);
    assert.equal(limited.sharedAskPool.queue.length, 0);
    release();
    run.resume();
    await execution;
    assert.equal(run.meta.status, "completed");
    assert.equal(readStubCalls(workspace).filter(c => c.prompt.includes("paused-reader")).length, 1);
  } finally {
    release?.();
    if (run.isLive()) run.stop("cleanup");
    await Promise.all([execution, blocker]);
  }
});

test("a clarification and a corrective request wait for resume without holding permits", async () => {
  for (const prompt of ["ESCALATE pause-clarification", "BADJSON pause-correction"]) {
    const run = engine.createRun({ name: prompt, script: workflowFixture(`
      interface Verdict { approved: boolean; feedback: string }
      return await agent("review").ask<Verdict>("${prompt}");
    `) });
    const before = readStubCalls(workspace).length;
    const pauseOnRetry = () => {
      if (run.snapshot().monitor.agents[0]?.state === "retrying") {
        run.events.off("change", pauseOnRetry);
        run.pause();
      }
    };
    if (prompt.startsWith("BADJSON")) run.events.on("change", pauseOnRetry);
    const execution = run.startExecution();
    try {
      if (prompt.startsWith("ESCALATE")) {
        await waitFor(() => run.questionsPending.size);
        run.pause();
        assert.equal(run.snapshot().questions.length, 1);
        run.answerQuestion([...run.questionsPending.keys()][0], "96");
      }
      await waitFor(() => run.dispatchGate);
      assert.equal(run.meta.pauseState, "paused");
      assert.equal(readStubCalls(workspace).length, before + 1);
      assert.equal(run.askPool.active, 0);
      run.resume();
      await execution;
      assert.equal(run.meta.status, "completed");
      assert.equal(run.snapshot().result.approved, true);
      assert.equal(readStubCalls(workspace).length, before + 2);
    } finally {
      if (run.isLive()) run.stop("cleanup");
      await execution;
    }
  }
});

test("an amendment inherits a paused queue and only the successor can resume", async () => {
  const old = engine.createRun({ name: "pause amendment", script: workflowFixture('return await hole("gate", "hold");') });
  await old.startExecution();
  old.pause();
  const run = engine.amendRun(old, { script: workflowFixture('return await agent().ask("paused-successor");') });
  try {
    await waitFor(() => run.dispatchGate);
    assert.equal(old.meta.status, "superseded");
    assert.equal(old.meta.pauseState, undefined);
    assert.equal(run.meta.pauseState, "paused");
    assert.equal(readStubCalls(workspace).some(c => c.prompt.includes("paused-successor")), false);
    run.resume();
    await waitFor(() => !run.isLive());
    assert.equal(run.meta.status, "completed");
  } finally {
    if (run.isLive()) run.stop("cleanup");
  }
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

test("overlapping writers wait across runs before taking slots, without blocking reads or unrelated paths", async () => {
  const limited = new Engine(workspace, { maxActiveAsks: 2, adaptiveModelSlots: true });
  const start = (name, action, workspacePath = workspace) => {
    const run = limited.createRun({ name, workspace: workspacePath, script: workflowFixture(`phase("Edit"); return await ${action};`) });
    const done = run.startExecution();
    return { run, done };
  };
  const release = path.join(workspace, "shared.release");
  fs.rmSync(release, { force:true });
  const first = start("first", 'agent("main", { writes:["src"] }).ask("HOLD_SHARED first-writer")');
  const waiting = ({ run }) => run.snapshot().phaseGraph.nodes[0].writeWaits?.length;
  const jobs = [first];
  try {
    await waitFor(() => first.run.meta.status !== "running" || readStubCalls(workspace).some(c => c.prompt.includes("first-writer")));
    assert.equal(first.run.meta.status, "running", JSON.stringify(first.run.error));
    const second = start("second", 'agent("next", { writes:["src/a.ts"] }).ask("conflicting-writer")');
    jobs.push(second);
    await waitFor(() => waiting(second) || second.run.meta.status !== "running");
    assert.equal(waiting(second), 1);
    assert.equal(second.run.askPool.active, 0);
    assert.equal(limited.sharedAskPool.active, 1);
    for (const action of ['agent("peer", { writes:["src2"] }).ask("disjoint")', 'agent("review", { readOnly:true }).ask("review")']) {
      const peer = start("peer", action);
      jobs.push(peer);
      await peer.done;
      assert.equal(peer.run.meta.status, "completed");
    }
    const legacy = start("legacy", 'agent().ask("unknown-writer")');
    const command = start("command", 'world.run("node", ["--version"])');
    jobs.push(legacy, command);
    await waitFor(() => waiting(legacy) && waiting(command));
    assert.equal(command.run.journal.all().some(e => e.k === "run_started"), false);
    legacy.run.stop("cancel queued writer");
    await legacy.done;
    second.run.pause();
    await waitFor(() => !waiting(second));
    fs.writeFileSync(release, "");
    await Promise.all([first.done, command.done]);
    assert.equal(command.run.meta.status, "completed");
    assert.equal(readStubCalls(workspace).some(c => /unknown-writer|conflicting-writer/.test(c.prompt)), false);
    second.run.resume();
    await second.done;
    assert.equal(second.run.meta.status, "completed");
    assert.equal(readStubCalls(workspace).filter(c => c.prompt.includes("conflicting-writer")).length, 1);
  } finally {
    fs.writeFileSync(release, "");
    for (const { run } of jobs) if (run.isLive()) run.stop("cleanup");
    await Promise.all(jobs.map(job => job.done));
  }
});

test("path reservations end at clarification and error, then resume after a pause", async () => {
  const run = engine.createRun({ name: "question", script: workflowFixture(`
    interface Verdict { approved: boolean; feedback: string }
    return await agent("owner", { writes: ["src"] }).ask<Verdict>("ESCALATE");
  `) });
  const execution = run.startExecution();
  try {
    await waitFor(() => run.questionsPending.size || run.meta.status !== "running");
    assert.equal(run.questionsPending.size, 1, JSON.stringify(run.error));
    run.pause();
    run.answerQuestion([...run.questionsPending.keys()][0], "96");
    await waitFor(() => run.dispatchGate);
    const failed = engine.createRun({ name:"failure", script: workflowFixture('return await agent("peer", { writes:["src"] }).ask("NOREPLY");') });
    await failed.startExecution();
    assert.equal(failed.meta.status, "errored");
    run.resume();
    await execution;
    assert.equal(run.meta.status, "completed");
  } finally {
    if (run.isLive()) run.stop("cleanup");
    await execution;
  }
});

test("a link that leaves the project while a writer waits prevents dispatch", async () => {
  const limited = new Engine(workspace, { maxActiveAsks: 1 });
  const run = limited.createRun({ name: "link", script: workflowFixture('return await agent("writer", { writes: ["link/new"] }).ask("stale-link");') });
  let release;
  const blocker = limited.sharedAskPool.run(() => new Promise(resolve => { release = resolve; }));
  const execution = run.startExecution();
  try {
    await waitFor(() => limited.sharedAskPool.queue.length);
    fs.symlinkSync(path.dirname(workspace), path.join(workspace, "link"), "junction");
    release();
    await execution;
    assert.equal(run.meta.status, "errored");
    assert.match(JSON.stringify(run.error), /escapes/);
    assert.equal(readStubCalls(workspace).some(c => c.prompt.includes("stale-link")), false);
  } finally {
    release?.();
    if (run.isLive()) run.stop("cleanup");
    await Promise.all([execution, blocker]);
  }
});
