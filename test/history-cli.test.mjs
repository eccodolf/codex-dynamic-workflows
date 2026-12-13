import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Engine } from "../dist/engine.js";
import { makeWorkspace, workflowFixture } from "./helpers.mjs";

test("the history CLI lists, watches and exports an existing run without Codex", async () => {
  const workspace = makeWorkspace("wf-history-cli");
  try {
    const dataDir = path.join(workspace, "isolated-history");
    const engine = new Engine(workspace, { runsRoot: path.join(dataDir, "runs") });
    const run = engine.createRun({ name: "history-cli", script: workflowFixture('report({ ok: true }); return "sample result";') });
    await run.startExecution();
    const env = {
      ...process.env, CODEX_WF_DATA_DIR: dataDir, CODEX_WF_ROOT: workspace,
      CODEX_BIN: path.join(workspace, "unavailable-cli"),
    };
    const entry = process.env.WF_TEST_ENTRY ?? fileURLToPath(new URL("../dist/index.js", import.meta.url));
    const cli = (...args) => execFileSync(process.execPath, [entry, ...args],
      { cwd: workspace, env, encoding: "utf8", stdio: "pipe", timeout: 8000 });
    const list = cli("list", "--project", workspace);
    assert.ok(list.trim(), "list should return JSON on stdout");
    assert.equal(JSON.parse(list).runs[0].id, run.id);
    assert.equal(JSON.parse(cli("status", run.id)).status, "completed");
    assert.equal(JSON.parse(cli("watch", run.id).trim()).id, run.id);
    assert.equal(JSON.parse(cli("export", run.id)).result, "sample result");
    assert.match(cli("export", run.id, "--format", "markdown"), /sample result/);
    assert.equal(fs.readdirSync(engine.runsDir()).length, 1);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("history list exposes filters and pagination and invalid commands exit with diagnostics", () => {
  const workspace = makeWorkspace("wf-history-cli-filters");
  try {
    const dataDir = path.join(workspace, "isolated-history");
    const engine = new Engine(workspace, { runsRoot: path.join(dataDir, "runs") });
    const savedWorkflow = { id: "saved-cli-template", revision: 3, name: "review", scope: "project" };
    const first = engine.createRun({ name: "Alpha review", script: workflowFixture("return 1;"), savedWorkflow });
    const second = engine.createRun({ name: "Beta review", script: workflowFixture("return 2;") });
    const entry = process.env.WF_TEST_ENTRY ?? fileURLToPath(new URL("../dist/index.js", import.meta.url));
    const env = { ...process.env, CODEX_WF_DATA_DIR: dataDir, CODEX_WF_ROOT: workspace };
    const call = (...args) => spawnSync(process.execPath, [entry, ...args], { cwd: workspace, env, encoding: "utf8", timeout: 8000 });
    const filters = ["list", "--name", "REVIEW", "--status", "awaiting_confirmation", "--limit", "1"];
    const firstPage = JSON.parse(call(...filters).stdout);
    assert.equal(firstPage.runs.length, 1);
    const rest = JSON.parse(call(...filters, "--after", firstPage.nextCursor).stdout);
    assert.deepEqual(new Set([firstPage.runs[0].id, rest.runs[0].id]), new Set([first.id, second.id]));
    assert.equal(rest.nextCursor, null);
    const pinned = JSON.parse(call("list", "--saved-workflow-id", savedWorkflow.id).stdout);
    assert.deepEqual(pinned.runs.map((run) => run.id), [first.id]);
    assert.deepEqual(pinned.runs[0].savedWorkflow, savedWorkflow);

    for (const [arguments_, diagnostic] of [
      [["list", "--limit", "1.5"], /limit/],
      [["list", "--status", "bogus"], /status/],
      [["list", "--project", "relative"], /absolute/],
      [["list", "--unknown"], /unknown/i],
      [["status", "missing"], /no workflow run/],
      [["status", first.id, "--timeout-ms", "5"], /unknown/i],
      [["export", first.id, "--format", "csv"], /format/],
      [["no-such-command"], /usage/i],
    ]) {
      const result = call(...arguments_);
      assert.notEqual(result.status, 0, arguments_.join(" "));
      assert.equal(result.stdout, "");
      assert.match(result.stderr, diagnostic);
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("watch streams a live transition and times out on an idle run without writes", async () => {
  const workspace = makeWorkspace("wf-history-cli-watch");
  const dataDir = path.join(workspace, "isolated-history");
  const engine = new Engine(workspace, { runsRoot: path.join(dataDir, "runs") });
  const first = engine.createRun({ name: "Live watch", script: workflowFixture("return 1;") });
  const second = engine.createRun({ name: "Idle watch", script: workflowFixture('return await hole("gate", "hold");') });
  const entry = process.env.WF_TEST_ENTRY ?? fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const env = { ...process.env, CODEX_WF_DATA_DIR: dataDir, CODEX_WF_ROOT: workspace };
  const child = spawn(process.execPath, [entry, "watch", first.id, "--timeout-ms", "5000"], { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] });
  const done = once(child, "close");
  try {
    const records = [];
    for await (const line of createInterface({ input: child.stdout })) {
      records.push(JSON.parse(line));
      if (records.length === 1) await first.startExecution();
    }
    assert.equal((await done)[0], 0);
    assert.equal(records[0].status, "awaiting_confirmation");
    assert.equal(records.at(-1).status, "completed");
    assert.equal(records.at(-1).watchEnd, undefined);

    await second.startExecution();
    second.pause();
    const files = fs.readdirSync(second.dir).sort();
    const metaPath = path.join(second.dir, "meta.json");
    const before = fs.readFileSync(metaPath, "utf8");
    const output = execFileSync(process.execPath, [entry, "watch", second.id, "--timeout-ms", "100"],
      { cwd: workspace, env, encoding: "utf8", timeout: 8000 });
    const idle = output.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    assert.equal(idle[0].id, second.id);
    assert.equal(idle[0].status, "waiting_holes");
    assert.equal(idle[0].pauseState, "paused");
    assert.equal(idle.at(-1).watchEnd, "timeout");
    assert.equal(idle.at(-1).timedOut, true);
    assert.deepEqual(fs.readdirSync(second.dir).sort(), files);
    assert.equal(fs.readFileSync(metaPath, "utf8"), before);
  } finally {
    child.kill();
    await done.catch(() => undefined);
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("prune-logs prints a preview and requires a same-plan confirmation to remove logs", async () => {
  const workspace = makeWorkspace("wf-retention-cli");
  try {
    const dataDir = path.join(workspace, "isolated-history");
    const engine = new Engine(workspace, { runsRoot: path.join(dataDir, "runs") });
    const run = engine.createRun({ name: "cleanup", script: workflowFixture('return "preserved";') });
    await run.startExecution();
    const env = { ...process.env, CODEX_WF_DATA_DIR: dataDir, CODEX_WF_ROOT: workspace };
    const entry = process.env.WF_TEST_ENTRY ?? fileURLToPath(new URL("../dist/index.js", import.meta.url));
    const input = ["prune-logs", "--project", workspace, "--before", new Date(Date.now() + 60_000).toISOString()];
    const cli = (...args) => execFileSync(process.execPath, [entry, ...args],
      { cwd: workspace, env, encoding: "utf8", stdio: "pipe", timeout: 8000 });
    const preview = JSON.parse(cli(...input));
    assert.deepEqual(preview.runs.map((record) => record.run_id), [run.id]);
    assert.ok(fs.existsSync(path.join(run.dir, "live.log")));
    assert.equal(JSON.parse(cli(...input, "--confirmation", preview.confirmation)).removed, 1);
    assert.equal(JSON.parse(cli("status", run.id)).result, "preserved");
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
