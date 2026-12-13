import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Engine } from "../dist/engine.js";
import { Store } from "../dist/store.js";
import { makeWorkspace, workflowFixture } from "./helpers.mjs";
import { rpcBody, rpcClient } from "./rpc.mjs";

const entry = process.env.WF_TEST_ENTRY ?? fileURLToPath(new URL("../dist/index.js", import.meta.url));

function fixture(t) {
  const root = makeWorkspace("wf-history-rerun");
  const project = path.join(root, "project");
  const data = path.join(root, "history");
  fs.mkdirSync(project);
  const env = {
    CODEX_WF_ROOT: project, CODEX_WF_DATA_DIR: data, CODEX_WF_MODE: "explicit",
    CODEX_WF_HOME: path.join(root, "catalog"), CODEX_BIN: path.join(root, "unavailable-cli"),
  };
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const connect = async (workspace = project, mode = "explicit") => {
    const client = await rpcClient(entry, {
      cwd: workspace, env: { ...env, CODEX_WF_ROOT: workspace, CODEX_WF_MODE: mode },
    });
    clients.push(client);
    return client;
  };
  return { root, project, data, connect };
}

async function call(client, name, args) {
  return rpcBody(await client.call(name, args));
}

async function reject(client, name, args, expected) {
  const result = await client.call(name, args);
  assert.equal(result.isError, true, result.content?.[0]?.text);
  assert.match(result.content[0].text, expected);
}

async function finished(client, runId) {
  let state = await call(client, "workflow_status", { run_id: runId });
  for (let count = 0; state.status === "running" && count < 10; count++) {
    state = await call(client, "workflow_wait", { run_id: runId, timeout_ms: 1000 });
  }
  assert.equal(state.status, "completed", JSON.stringify(state.error));
  return state;
}

test("MCP rerun prepares the original saved revision and starts a fresh run only with new approval", async (t) => {
  const { root, project, data, connect } = fixture(t);
  const client = await connect();
  const catalog = new Store(project);
  const script = workflowFixture('report({label: args.label}); return args.label;');
  const definition = {
    name: "template", description: "Test", scope: "project", script,
    args: { label: { type: "string", description: "Label", default: "default" } },
  };
  const { id, revision, name, scope } = catalog.save(definition);
  const source = await call(client, "workflow_create", {
    saved: { name, scope, expected_id: id, expected_revision: revision, args: { label: "original" } },
    model: "fixture-model", sandbox: "read-only", world_commands: "deny", max_tokens: 500, max_concurrency: 2,
  });
  await call(client, "workflow_allow_session", { run_id: source.run_id, confirmation: source.confirmation });
  await call(client, "workflow_start", { run_id: source.run_id, confirmation: source.confirmation });
  const before = await finished(client, source.run_id);
  const sourceMeta = path.join(data, "runs", source.run_id, "meta.json");
  const metadata = fs.readFileSync(sourceMeta, "utf8");
  catalog.save({ ...definition, script: workflowFixture('return "catalog revision 2";'), overwrite: true });

  const draft = await call(client, "workflow_rerun", { run_id: source.run_id });
  assert.notEqual(draft.run_id, source.run_id);
  assert.equal(draft.rerunOf, source.run_id);
  assert.deepEqual(draft.summary.estimate.historical, { count:1, p50Ms:before.durationMs, p50Tokens:0 });
  assert.equal(draft.status, "awaiting_confirmation");
  assert.equal(draft.script, script);
  assert.deepEqual(draft.args, { label: "original" });
  assert.deepEqual(draft.savedWorkflow, { id, revision, name, scope });
  assert.deepEqual(draft.settings, source.settings);
  const pending = await call(client, "workflow_status", { run_id: draft.run_id });
  assert.equal(pending.rerunOf, source.run_id);
  assert.deepEqual(pending.reports, []);
  assert.equal(pending.result, undefined);
  const otherProject = path.join(root, "other");
  fs.mkdirSync(otherProject);
  const outsider = await connect(otherProject);
  await reject(outsider, "workflow_draft", { run_id: draft.run_id, workspace: project }, /caller project/i);
  await reject(outsider, "workflow_start", { run_id: draft.run_id, confirmation: draft.confirmation }, /project/i);
  await reject(client, "workflow_start", { run_id: draft.run_id }, /confirmation/i);
  await reject(client, "workflow_start", { run_id: draft.run_id, use_session_consent: true }, /confirmation/i);
  await reject(client, "workflow_start", { run_id: draft.run_id, confirmation: source.confirmation }, /confirmation/i);
  await reject(client, "workflow_amend", { run_id: draft.run_id, model: "another-model" }, /unstarted|approval/i);
  const canceled = await call(client, "workflow_rerun", { run_id: source.run_id });
  await call(client, "workflow_stop", { run_id: canceled.run_id });
  await reject(client, "workflow_resume", { run_id: canceled.run_id }, /unstarted|approval/i);
  await call(client, "workflow_start", { run_id: draft.run_id, confirmation: draft.confirmation });
  const result = await finished(client, draft.run_id);
  assert.equal(result.result, "original");
  assert.equal(result.rerunOf, source.run_id);
  assert.deepEqual(result.forecast.historical, draft.summary.estimate.historical);
  assert.equal(result.reports.length, 1);
  assert.equal(result.supersedes, undefined);
  assert.equal(fs.readFileSync(sourceMeta, "utf8"), metadata);
  assert.deepEqual(await finished(client, source.run_id), before);
  const list = await call(client, "workflow_list_runs", { project });
  assert.equal(list.runs.find((run) => run.id === draft.run_id).rerunOf, source.run_id);
});

test("MCP rerun rejects foreign, unfinished, unverified and edited history before making a draft", async (t) => {
  const { root, project, data, connect } = fixture(t);
  const engine = new Engine(project, { runsRoot: path.join(data, "runs") });
  const done = async (name) => {
    const run = engine.createRun({ name, script: workflowFixture("return 1;") });
    await run.startExecution();
    run.journal.close();
    return run;
  };
  const source = await done("completed");
  const noDigest = await done("unverified");
  const modified = await done("modified");
  const pending = engine.createRun({ name: "pending", script: workflowFixture("return 1;") });
  pending.journal.close();
  const meta = path.join(noDigest.dir, "meta.json");
  const unverified = JSON.parse(fs.readFileSync(meta, "utf8"));
  delete unverified.scriptDigest;
  fs.writeFileSync(meta, JSON.stringify(unverified));
  fs.writeFileSync(modified.meta.scriptPath, "return 42;");
  const otherProject = path.join(root, "other");
  fs.mkdirSync(otherProject);
  const caller = await connect();
  const outsider = await connect(otherProject);
  const off = await connect(project, "off");
  const paths = fs.readdirSync(engine.runsDir());

  await reject(outsider, "workflow_rerun", { run_id: source.id }, /project/i);
  await reject(outsider, "workflow_rerun", { run_id: source.id, workspace: project }, /caller project/i);
  await reject(caller, "workflow_rerun", { run_id: pending.id }, /finished|terminal/i);
  await reject(caller, "workflow_rerun", { run_id: noDigest.id }, /digest|verify/i);
  await reject(caller, "workflow_rerun", { run_id: modified.id }, /script.*changed|digest/i);
  await reject(off, "workflow_rerun", { run_id: source.id }, /off/i);
  assert.deepEqual(fs.readdirSync(engine.runsDir()), paths);
});
