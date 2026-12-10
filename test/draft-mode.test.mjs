import { workflowFixture } from "./helpers.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { Store } from "../dist/store.js";
import { callTool } from "../dist/tools.js";

let temp, ctx, savedMode;
before(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-draft-mode-"));
  const engine = new Engine(temp, { runsRoot: path.join(temp, "runs") });
  ctx = { engine, store: new Store(temp) };
  savedMode = process.env.CODEX_WF_MODE;
});
after(() => {
  if (savedMode === undefined) delete process.env.CODEX_WF_MODE;
  else process.env.CODEX_WF_MODE = savedMode;
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function invoke(name, input, context = ctx) {
  const result = await callTool(context, name, input);
  assert.equal(result.isError, undefined, result.text);
  return JSON.parse(result.text);
}

async function rejects(name, input, pattern, context = ctx) {
  const result = await callTool(context, name, input);
  assert.equal(result.isError, true, result.text);
  assert.match(result.text, pattern);
}

test("explicit mode is the default and describes an inspectable prepared draft", async () => {
  delete process.env.CODEX_WF_MODE;
  const script = workflowFixture('phase("Review"); const reviewer = agent("reviewer"); return 1;');
  const preferences = await invoke("workflow_preferences", {});
  assert.equal(preferences.mode, "explicit");
  await rejects("workflow_create", { script, invocation: "auto" }, /explicit|auto/i);
  const created = await invoke("workflow_create", {
    name: "Review draft", script, model: "fixture-model", max_concurrency: 3, max_tokens: 1000, sandbox: "read-only",
  });
  assert.equal(created.status, "awaiting_confirmation");
  assert.equal(created.script, script);
  assert.deepEqual(created.summary.roles, ["reviewer"]);
  assert.deepEqual(created.settings, {
    model: "fixture-model", maxConcurrency: 3, maxTokens: 1000, sandbox: "read-only", worldCommands: "allow",
  });
  const inspected = await invoke("workflow_draft", { run_id: created.run_id });
  assert.equal(inspected.script, script);
  assert.equal(inspected.confirmation, created.confirmation);
  assert.equal(ctx.engine.getRun(created.run_id).isLive(), false);
});

test("off mode blocks new drafts and starts while history stays readable", async () => {
  process.env.CODEX_WF_MODE = "explicit";
  const created = await invoke("workflow_create", { script: workflowFixture("return 2;") });
  const before = ctx.engine.listRuns().length;
  process.env.CODEX_WF_MODE = "off";
  assert.equal((await invoke("workflow_preferences", {})).mode, "off");
  await rejects("workflow_create", { script: workflowFixture("return 3;"), auto_confirm: true }, /off/i);
  await rejects("workflow_start", { run_id: created.run_id }, /off/i);
  await rejects("workflow_configure_draft", { run_id: created.run_id, max_concurrency: 1 }, /off/i);
  assert.equal((await invoke("workflow_status", { run_id: created.run_id })).status, "awaiting_confirmation");
  assert.equal(ctx.engine.listRuns().length, before);
});

test("auto mode can propose drafts without treating auto_confirm as approval", async () => {
  process.env.CODEX_WF_MODE = "auto";
  const options = { script: workflowFixture("return 4;"), invocation: "auto", model: "fixture-model" };
  const withoutGrant = await invoke("workflow_create", { ...options, auto_confirm: true });
  assert.equal(withoutGrant.status, "awaiting_confirmation");
  await rejects("workflow_start", { run_id: withoutGrant.run_id }, /confirmation|consent/i);
  const started = await invoke("workflow_start", {
    run_id: withoutGrant.run_id, confirmation: withoutGrant.confirmation,
  });
  assert.equal(started.started, true);
});

test("session consent is exact to the draft settings and does not cross MCP contexts", async () => {
  process.env.CODEX_WF_MODE = "auto";
  const options = { script: workflowFixture("return args.value;"), args: { value: 5 }, model: "fixture-model",
    max_concurrency: 2, sandbox: "read-only", invocation: "auto" };
  const draft = await invoke("workflow_create", options);
  const approved = await invoke("workflow_allow_session", {
    run_id: draft.run_id, confirmation: draft.confirmation,
  });
  assert.equal(approved.allowed, true);
  assert.equal(ctx.engine.getRun(draft.run_id).isLive(), false);
  await rejects("workflow_start", { run_id: draft.run_id, use_session_consent: true }, /session consent/i, { ...ctx });
  const matching = await invoke("workflow_create", { ...options, use_session_consent: true });
  assert.notEqual(matching.status, "awaiting_confirmation");
  const changed = await invoke("workflow_create", { ...options, args: { value: 6 }, use_session_consent: true });
  assert.equal(changed.status, "awaiting_confirmation");
  const sibling = path.join(temp, "sibling");
  fs.mkdirSync(sibling);
  const moved = await invoke("workflow_create", { ...options, workspace: sibling, use_session_consent: true });
  assert.equal(moved.status, "awaiting_confirmation");

  const updated = await invoke("workflow_configure_draft", {
    run_id: draft.run_id, max_concurrency: 4, model: "different-model",
  });
  assert.equal(updated.status, "awaiting_confirmation");
  assert.equal(updated.settings.maxConcurrency, 4);
  assert.equal(updated.settings.model, "different-model");
  assert.notEqual(updated.confirmation, draft.confirmation);
  assert.equal(ctx.engine.getRun(draft.run_id).isLive(), false);
  await rejects("workflow_start", { run_id: draft.run_id, confirmation: draft.confirmation }, /confirmation/i);
  await rejects("workflow_start", { run_id: draft.run_id, use_session_consent: true }, /session consent/i);
  const started = await invoke("workflow_start", { run_id: draft.run_id, confirmation: updated.confirmation });
  assert.equal(started.started, true);
});
