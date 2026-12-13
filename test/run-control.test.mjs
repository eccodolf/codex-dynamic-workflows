import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { Script } from "node:vm";
import { Engine } from "../dist/engine.js";
import { Store } from "../dist/store.js";
import { callTool } from "../dist/tools.js";
import { makeWorkspace, waitFor, workflowFixture } from "./helpers.mjs";

let workspace;
let engine;
let ctx;
before(() => {
  workspace = makeWorkspace("wf-run-control");
  engine = new Engine(workspace);
  ctx = { engine, store: new Store(workspace) };
});
after(() => {
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test("approved source cannot change between preview and execution", async () => {
  const { text } = await callTool(ctx, "workflow_create", { script: workflowFixture("return 1;") });
  const run = engine.getRun(JSON.parse(text).run_id);
  fs.writeFileSync(run.meta.scriptPath, "return 2;", "utf8");
  const started = await callTool(ctx, "workflow_start", { run_id: run.id });
  assert.equal(started.isError, true);
  assert.match(started.text, /script.*changed/i);
  assert.equal(run.meta.status, "awaiting_confirmation");
});

test("a run with command execution denied reports policy during prepare", async () => {
  const { text } = await callTool(ctx, "workflow_create", {
    world_commands: "deny", script: workflowFixture('return await world.run("node", ["--version"]);'),
  });
  const result = JSON.parse(text);
  assert.equal(result.compiled, false);
  assert.match(result.diagnostics, /command execution.*denied/i);
});

test("snippets require an explicit choice to execute external commands", async () => {
  const code = 'const check = await world.run("node", ["--version"]); return check.exitCode;';
  const denied = await callTool(ctx, "workflow_eval_snippet", { code });
  assert.equal(denied.isError, true);
  assert.match(denied.text, /allow_commands/);
  const allowed = await callTool(ctx, "workflow_eval_snippet", { code, allow_commands: true });
  assert.equal(allowed.isError, undefined, allowed.text);
  assert.equal(JSON.parse(allowed.text).result, 0);
});

test("snippet commands wait for declared writes and a queued timeout cannot launch later", async t => {
  let release;
  const owner = {};
  const blocker = engine.writeQueue.run({ owner, workspace, paths: ["src"] }, () => {}, (_, start) => {
    start();
    return new Promise(resolve => { release = resolve; });
  });
  const code = 'return await world.run("node", ["-e", "require(\'fs\').appendFileSync(\'snippet-log\', \'run\')"]);';
  const execute = timeout_ms => callTool(ctx, "workflow_eval_snippet", { code, timeout_ms, allow_commands: true });
  const log = path.join(workspace, "snippet-log");
  try {
    const run = Script.prototype.runInContext;
    const injection = t.mock.method(Script.prototype, "runInContext", function(context, options) {
      const result = run.call(this, context, options);
      if (!options?.timeout) return result;
      result.catch(() => undefined);
      throw new Error("Injected synchronous VM timeout");
    });
    const sync = await execute(10000);
    injection.mock.restore();
    assert.match(sync.text, /synchronous VM timeout/);
    assert.equal(engine.writeQueue.tickets.size, 1);
    const timedOut = await execute(1000);
    assert.equal(timedOut.isError, true, timedOut.text);
    assert.match(timedOut.text, /timeout/);
    assert.equal(engine.writeQueue.tickets.size, 1);
    const waiting = execute(10000);
    await waitFor(() => engine.writeQueue.tickets.size === 2);
    assert.equal(fs.existsSync(log), false);
    release();
    const done = await waiting;
    assert.equal(JSON.parse(done.text).result.exitCode, 0);
    assert.equal(fs.readFileSync(log, "utf8"), "run");
  } finally {
    release();
    await blocker;
  }
});

test("a timed-out snippet keeps its active command's claim until the child exits", async () => {
  const command = `
    const fs = require("node:fs");
    fs.writeFileSync("snippet-active", "");
    const timer = setInterval(() => { if (fs.existsSync("snippet-release")) clearInterval(timer); }, 20);
    setTimeout(() => clearInterval(timer), 10000).unref();
  `;
  const code = `return await world.run("node", ["-e", ${JSON.stringify(command)}]);`;
  try {
    const timedOut = await callTool(ctx, "workflow_eval_snippet", { code, timeout_ms: 1500, allow_commands: true });
    assert.match(timedOut.text, /timeout/);
    await waitFor(() => fs.existsSync(path.join(workspace, "snippet-active")));
    assert.equal(engine.writeQueue.tickets.size, 1);
  } finally {
    fs.writeFileSync(path.join(workspace, "snippet-release"), "");
    await waitFor(() => engine.writeQueue.tickets.size === 0);
  }
});

test("completed run snapshots retain elapsed execution time after reopening", async () => {
  const run = engine.createRun({ name: "timing", script: workflowFixture("return 1;") });
  assert.equal(run.snapshot().startedAt, undefined);
  await run.startExecution();
  const snapshot = new Engine(workspace).getRun(run.id).snapshot();
  assert.equal(snapshot.status, "completed");
  assert.ok(Number.isFinite(Date.parse(snapshot.startedAt)));
  assert.ok(Number.isFinite(Date.parse(snapshot.finishedAt)));
  assert.ok(snapshot.durationMs >= 0);
  assert.equal(snapshot.durationMs, Date.parse(snapshot.finishedAt) - Date.parse(snapshot.startedAt));
});

test("a failed metadata replacement leaves the previous bytes and current setting intact", () => {
  const run = engine.createRun({ name: "metadata", maxConcurrency: 2, script: workflowFixture("return 1;") });
  const meta = path.join(run.dir, "meta.json");
  const before = fs.readFileSync(meta, "utf8");
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === meta) throw new Error("simulated metadata replacement failure");
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => run.setMaxConcurrency(3), /simulated metadata replacement failure/);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  assert.equal(fs.readFileSync(meta, "utf8"), before);
  assert.equal(run.meta.maxConcurrency, 2);
  assert.equal(fs.readdirSync(run.dir).some((name) => name.startsWith("meta.json.")), false);
});

test("snippets and workflows keep command working directories within their project", async () => {
  const command = 'return await world.run("node", ["--version"], { cwd: ".." });';
  const snippet = await callTool(ctx, "workflow_eval_snippet", { code: command, allow_commands: true });
  assert.equal(snippet.isError, true);
  assert.match(snippet.text, /escapes the workspace/);

  const run = engine.createRun({ name: "cwd-boundary", script: workflowFixture(command) });
  await run.startExecution();
  assert.equal(run.meta.status, "errored");
  assert.match(run.snapshot().error.message, /escapes the workspace/);
});

test("history pagination and filters only return entries matching the selected project", async () => {
  const other = path.join(workspace, "src");
  engine.createRun({ workspace, name: "Alpha run", script: workflowFixture("return 1;") });
  engine.createRun({ workspace: other, name: "Alpha other project", script: workflowFixture("return 1;") });
  engine.createRun({ workspace, name: "Alpha second run", script: workflowFixture("return 1;") });
  engine.createRun({ workspace, name: "Different run", script: workflowFixture("return 1;") });
  const input = { project: workspace, name: "alpha", status: "awaiting_confirmation", limit: 1 };
  const page = JSON.parse((await callTool(ctx, "workflow_list_runs", input)).text);
  assert.equal(page.runs.length, 1);
  assert.equal(page.runs[0].workspace, workspace);
  assert.match(page.runs[0].name, /^Alpha/);
  assert.equal(page.nextCursor, page.runs[0].id);
  const rest = JSON.parse((await callTool(ctx, "workflow_list_runs", { ...input, after: page.nextCursor })).text);
  assert.equal(rest.runs.length, 1);
  assert.equal(rest.runs[0].workspace, workspace);
  assert.match(rest.runs[0].name, /^Alpha/);
  assert.notEqual(rest.runs[0].id, page.runs[0].id);
  assert.equal(rest.nextCursor, null);
});

test("snapshots distinguish local, another session and interrupted execution", async () => {
  const run = engine.createRun({ name: "ownership", script: workflowFixture('return await hole("approval", "hold");') });
  const execution = run.startExecution();
  try {
    assert.equal(run.snapshot().execution, "local");
    assert.equal(new Engine(workspace).getRun(run.id).snapshot().execution, "other_session");
    const interrupted = engine.createRun({ name: "interrupted", script: workflowFixture("return 1;") });
    const file = path.join(interrupted.dir, "meta.json");
    const meta = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...meta, status: "running" }), "utf8");
    assert.equal(new Engine(workspace).getRun(interrupted.id).snapshot().execution, "interrupted");
  } finally {
    if (run.isLive()) run.stop("test cleanup");
    await execution;
  }
});

test("amend executes captured approved bytes even when another editor changes the source", async () => {
  const run = engine.createRun({ name: "source-approval", script: workflowFixture('return "approved source";') });
  await run.startExecution();
  const input = { run_id: run.id, name: "approved settings" };
  const draft = JSON.parse((await callTool(ctx, "workflow_amend", input)).text);
  const read = fs.readFileSync;
  let changed = false;
  fs.readFileSync = (file, ...options) => {
    const source = read(file, ...options);
    if (!changed && file === run.meta.scriptPath) {
      changed = true;
      fs.writeFileSync(run.meta.scriptPath, 'return "unapproved replacement";', "utf8");
    }
    return source;
  };
  syncBuiltinESMExports();
  let applied;
  try {
    applied = await callTool(ctx, "workflow_amend", { ...input, confirmation: draft.confirmation });
  } finally {
    fs.readFileSync = read;
    syncBuiltinESMExports();
  }
  assert.equal(applied.isError, undefined, applied.text);
  const successor = engine.getRun(JSON.parse(applied.text).run_id);
  for (let attempt = 0; attempt < 100 && successor.isLive(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(successor.snapshot().result, "approved source");
});

test("filling a hole refuses a changed base before applying approved bytes", async () => {
  const script = workflowFixture('return await hole<number>("approval", "hold");');
  const run = engine.createRun({ name: "fill-drift", script });
  const execution = run.startExecution();
  try {
    for (let attempt = 0; attempt < 100 && run.meta.status !== "waiting_holes"; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(run.meta.status, "waiting_holes");
    const input = { run_id: run.id, hole: "approval", script: "return 42;" };
    const plan = JSON.parse((await callTool(ctx, "workflow_fill_hole", input)).text);
    const read = fs.readFileSync;
    let changed = false;
    fs.readFileSync = (file, ...options) => {
      const source = read(file, ...options);
      if (!changed && file === run.meta.scriptPath) {
        changed = true;
        fs.writeFileSync(run.meta.scriptPath, "// newer edit\n" + script, "utf8");
      }
      return source;
    };
    syncBuiltinESMExports();
    let result;
    try {
      result = await callTool(ctx, "workflow_fill_hole", { ...input, confirmation: plan.confirmation });
    } finally {
      fs.readFileSync = read;
      syncBuiltinESMExports();
    }
    assert.match(result.text, /changed|stale|prepare/i);
    assert.equal(run.meta.status, "waiting_holes");
    assert.equal(fs.readFileSync(run.meta.scriptPath, "utf8"), "// newer edit\n" + script);
  } finally {
    if (run.isLive()) run.stop("test cleanup");
    await execution;
  }
});
