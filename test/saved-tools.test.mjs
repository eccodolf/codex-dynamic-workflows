import { workflowFixture } from "./helpers.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { Store } from "../dist/store.js";
import { callTool } from "../dist/tools.js";

let temp, ctx, savedHome, dataDir;
before(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-saved-tools-"));
  savedHome = process.env.CODEX_WF_HOME;
  dataDir = process.env.CODEX_WF_DATA_DIR;
  process.env.CODEX_WF_HOME = path.join(temp, "global");
  process.env.CODEX_WF_DATA_DIR = path.join(temp, "history");
  const workspace = path.join(temp, "project");
  fs.mkdirSync(workspace);
  ctx = { engine: new Engine(workspace), store: new Store(workspace) };
});
after(() => {
  for (const [key, value] of [["CODEX_WF_HOME", savedHome], ["CODEX_WF_DATA_DIR", dataDir]]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function invoke(name, input) {
  const result = await callTool(ctx, name, input);
  assert.equal(result.isError, undefined, result.text);
  return JSON.parse(result.text);
}

async function rejects(name, input, pattern) {
  const result = await callTool(ctx, name, input);
  assert.equal(result.isError, true, result.text);
  assert.match(result.text, pattern);
}

const selection = (saved) => ({ name: saved.name, scope: saved.scope, expected_id: saved.id, expected_revision: saved.revision });
const labelArgs = { label: { type: "string", description: "Label to display", required: true, default: "main" } };

test("linear scripts cannot be prepared or saved as workflows", async () => {
  const definition = { name: "linear", description: "One path", script: "return 1;" };
  const draft = await invoke("workflow_create", definition);
  assert.equal(draft.compiled, false);
  assert.match(draft.diagnostics, /linear workflow/i);
  assert.equal(draft.run_id, undefined);
  await rejects("workflow_save", { ...definition, scope: "project" }, /linear workflow/i);
});

test("saved catalog lists both scopes explicitly and exposes a launch form", async () => {
  const base = { name: "catalog", description: "Catalog", script: workflowFixture("return args.label;"), args: labelArgs };
  const global = (await invoke("workflow_save", { ...base, scope: "global" })).saved;
  const project = (await invoke("workflow_save", { ...base, scope: "project" })).saved;
  assert.ok(project.id && project.revision);
  assert.notEqual(project.id, global.id);
  const library = await invoke("workflow_list_saved", { scope: "all" });
  assert.equal(library.workflows.filter((item) => item.name === base.name).length, 2);
  const legacyView = await invoke("workflow_list_saved", {});
  assert.equal(legacyView.workflows.find((item) => item.name === base.name).id, project.id);
  const details = await invoke("workflow_get_saved", selection(global));
  assert.equal(details.workflow.id, global.id);
  assert.equal(details.workflow.script, base.script);
  assert.deepEqual(details.form, [{ name: "label", ...labelArgs.label }]);
});

test("saved move, overwrite and delete apply only to the selected scope and revision", async () => {
  const base = { name: "management", scope: "project", description: "Manage", script: workflowFixture("return 1;") };
  const original = (await invoke("workflow_save", base)).saved;
  await rejects("workflow_save", { ...base, overwrite: true }, /expected_id|selection/i);
  const moved = (await invoke("workflow_move_saved", { ...selection(original), to_scope: "global" })).moved;
  assert.equal(moved.id, original.id);
  assert.equal(moved.revision, original.revision + 1);
  assert.equal(moved.scope, "global");
  await rejects("workflow_delete_saved", { ...selection(moved), expected_revision: original.revision }, /revision/i);
  const removed = (await invoke("workflow_delete_saved", selection(moved))).deleted;
  assert.equal(removed.id, original.id);
  await rejects("workflow_get_saved", { name: base.name, scope: "global" }, /no saved workflow/i);
});

test("export and import transfer the script and argument metadata and create a distinct definition", async () => {
  const saved = (await invoke("workflow_save", {
    name: "portable-source", scope: "project", description: "Share", script: workflowFixture("return args.label;"), args: labelArgs,
  })).saved;
  const { bundle } = await invoke("workflow_export_saved", selection(saved));
  assert.equal(bundle.workflow.script, workflowFixture("return args.label;"));
  assert.equal(Object.hasOwn(bundle.workflow, "file"), false);
  const imported = (await invoke("workflow_import_saved", { bundle, scope: "global", name: "portable-import" })).saved;
  assert.notEqual(imported.id, saved.id);
  const details = await invoke("workflow_get_saved", selection(imported));
  assert.deepEqual(details.workflow.args, labelArgs);
});

test("saved workflow preview stays read-only and save-as-is retains run provenance", async () => {
  const run = await invoke("workflow_create", { name: "Source run", script: workflowFixture("return 7;") });
  const choice = { run_id: run.run_id, name: "from-source-run", scope: "project", description: "Keep it" };
  const preview = await invoke("workflow_save", { ...choice, preview: true });
  assert.equal(preview.prepared, true);
  assert.equal(preview.workflow.script, workflowFixture("return 7;"));
  assert.equal(preview.workflow.sourceRunId, run.run_id);
  await rejects("workflow_get_saved", { name: choice.name, scope: "project" }, /no saved workflow/i);
  const saved = (await invoke("workflow_save", choice)).saved;
  const details = await invoke("workflow_get_saved", selection(saved));
  assert.equal(details.workflow.sourceRunId, run.run_id);
  await rejects("workflow_save", { ...choice, script: workflowFixture("return 8;") }, /exactly one/i);

  const refined = await invoke("workflow_save", {
    name: "refined", scope: "project", description: "Use a supplied argument", script: workflowFixture("return args.item;"),
    args: { item: { type: "string", description: "Item to analyze", required: true } }, preview: true,
  });
  assert.deepEqual(refined.form, [{ name: "item", type: "string", description: "Item to analyze", required: true }]);
});

test("saved launches consume defaults and amendments keep the original selected revision", async () => {
  const input = {
    name: "run-pinned", scope: "project", description: "Pinned", script: workflowFixture("return args.label;"), args: labelArgs,
  };
  const saved = (await invoke("workflow_save", input)).saved;
  const source = { name: saved.name, scope: saved.scope, id: saved.id, revision: saved.revision };
  const launched = await invoke("workflow_create", { saved: selection(saved) });
  assert.deepEqual(launched.savedWorkflow, source);
  assert.deepEqual(launched.args, { label: "main" });
  await invoke("workflow_start", { run_id: launched.run_id });
  const first = await invoke("workflow_status", { run_id: launched.run_id });
  assert.deepEqual(first.savedWorkflow, source);
  const revised = (await invoke("workflow_save", { ...input, ...selection(saved), overwrite: true, script: workflowFixture("return 'new template';") })).saved;
  assert.equal(revised.revision, saved.revision + 1);
  await rejects("workflow_create", { saved: selection(saved) }, /revision/i);
  const change = { run_id: launched.run_id, script: workflowFixture("return args.label + '!';") };
  const plan = await invoke("workflow_amend", change);
  const successor = await invoke("workflow_amend", { ...change, confirmation: plan.confirmation });
  assert.deepEqual(successor.snapshot.savedWorkflow, source);
  const reopened = new Engine(ctx.engine.workspace).getRun(successor.run_id);
  assert.deepEqual(reopened.meta.savedWorkflow, source);
  assert.deepEqual(reopened.meta.args, { label: "main" });
});
