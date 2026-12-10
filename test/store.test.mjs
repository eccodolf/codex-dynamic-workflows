import { workflowFixture } from "./helpers.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { Store } from "../dist/store.js";

let ws;
let store;

before(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), "wf-store-"));
  // keep the real ~/.codex-workflow untouched
  process.env.CODEX_WF_HOME = path.join(ws, "global-home");
  store = new Store(ws);
});

after(() => {
  delete process.env.CODEX_WF_HOME;
  fs.rmSync(ws, { recursive: true, force: true });
});

test("save + list roundtrip with scopes", () => {
  store.save({ name: "pr-review", description: "Reviews a PR", script: workflowFixture("return 1;"), scope: "project" });
  store.save({ name: "global-thing", description: "Works anywhere", script: workflowFixture("return 2;"), scope: "global" });
  const { workflows, invalid } = store.list();
  assert.equal(invalid.length, 0);
  const names = workflows.map((w) => w.name);
  assert.deepEqual(names, ["global-thing", "pr-review"]);
  assert.equal(workflows.find((w) => w.name === "pr-review").scope, "project");
});

test("save rejects bad names and refuses to overwrite silently", () => {
  assert.throws(() => store.save({ name: "no spaces!", description: "x", script: "", scope: "project" }), /name must be/);
  store.save({ name: "dup", description: "first", script: workflowFixture("return 1;"), scope: "project" });
  assert.throws(() => store.save({ name: "dup", description: "second", script: workflowFixture("return 2;"), scope: "project" }), /already exists/);
  store.save({ name: "dup", description: "second", script: workflowFixture("return 2;"), scope: "project", overwrite: true });
  assert.equal(store.get("dup").description, "second");
});

test("project shadows a global with the same name", () => {
  store.save({ name: "shadow", description: "global", script: workflowFixture("return 'g';"), scope: "global" });
  store.save({ name: "shadow", description: "project", script: workflowFixture("return 'p';"), scope: "project" });
  assert.equal(store.get("shadow").description, "project");
  assert.equal(store.get("shadow", "global").description, "global");
  assert.equal(store.get("shadow", "project").description, "project");
});

test("get rejects unknown names", () => {
  assert.throws(() => store.get("missing"), /no saved workflow/);
  assert.throws(() => store.get("pr-review", "global"), /no saved workflow/);
});

test("list reports hand-edited files as invalid instead of skipping silently", () => {
  const dir = store.projectSavedDir();
  fs.writeFileSync(path.join(dir, "broken.json"), "{ not json");
  const { invalid } = store.list();
  assert.ok(invalid.some((line) => line.includes("broken.json")));
});

test("validateArgs enforces declarations", () => {
  const saved = {
    name: "v",
    description: "x",
    script: "",
    args: {
      pr: { type: "number", description: "PR number", required: true },
      label: { type: "string", description: "label", default: "main" },
      extra: { type: "json", description: "anything" },
    },
  };
  store.validateArgs(saved, { pr: 1 });
  // pr is required with no default: an empty call is rejected
  assert.throws(() => store.validateArgs(saved, {}), /missing required argument "pr"/);
  assert.throws(() => store.validateArgs(saved, { pr: "one" }), /must be a number/);
  assert.throws(() => store.validateArgs(saved, { pr: 1, nope: true }), /not declared/);
  store.validateArgs(saved, { pr: 2, extra: { any: "shape" } });
});

test("writeDraft writes a unique file per submission", () => {
  const a = store.writeDraft("my flow", "return 1;");
  const b = store.writeDraft("my flow", "return 2;");
  assert.notEqual(a, b);
  assert.equal(fs.readFileSync(a, "utf8"), "return 1;");
  assert.ok(a.endsWith(".ts"));
});

test("legacy definitions get a stable revision without rewriting the JSON", () => {
  const name = "legacy-definition";
  const file = path.join(store.projectSavedDir(), name + ".json");
  const original = '{"name":"legacy-definition","description":"old","script":"return 1;"}';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, original);
  const loaded = store.get(name, "project");
  assert.ok(loaded.id);
  assert.equal(loaded.revision, 1);
  assert.equal(new Store(ws).get(name).id, loaded.id);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.throws(() => store.get("../outside", "project"), /workflow name/);
});

test("explicit library listing includes both sides of a shadowed name", () => {
  const flows = store.list("all").workflows.filter((item) => item.name === "shadow");
  assert.deepEqual(flows.map((item) => item.scope).sort(), ["global", "project"]);
  assert.notEqual(flows[0].id, flows[1].id);
  assert.equal(store.list().workflows.filter((item) => item.name === "shadow").length, 1);
  assert.equal(store.list("global").workflows.find((item) => item.name === "shadow").description, "global");
});

test("selected revision updates preserve identity and reject a replaced definition", () => {
  const input = { name: "revisions", scope: "project", description: "original", script: workflowFixture("return 1;") };
  const initial = store.save(input);
  const selected = { expectedRevision: initial.revision, expectedId: initial.id };
  const edited = store.save({ ...input, ...selected, overwrite: true, script: workflowFixture("return 2;") });
  assert.equal(edited.id, initial.id);
  assert.equal(edited.revision, 2);
  assert.throws(() => store.save({ ...input, ...selected, overwrite: true }), /revision/i);
  assert.equal(store.get(input.name).script, workflowFixture("return 2;"));

  store.remove({ name: input.name, scope: input.scope, expectedId: edited.id, expectedRevision: edited.revision });
  const replacement = store.save(input);
  assert.notEqual(replacement.id, initial.id);
  assert.equal(replacement.revision, selected.expectedRevision);
  assert.throws(() => store.remove({ name: input.name, scope: input.scope, ...selected }), /identity/i);
  assert.throws(() => store.save({ ...input, ...selected, overwrite: true }), /identity/i);
  assert.equal(store.get(input.name).id, replacement.id);
});

test("moves reject occupied targets and preserve the selected identity across scopes", () => {
  const input = { name: "move-origin", scope: "project", description: "moving", script: workflowFixture("return 1;") };
  const original = store.save(input);
  const other = store.save({ ...input, scope: "global", description: "occupied" });
  const move = { name: input.name, scope: "project", toScope: "global", expectedId: original.id, expectedRevision: original.revision };
  assert.throws(() => store.move(move), /already exists/);
  assert.equal(store.get(input.name, "global").id, other.id);
  assert.equal(store.get(input.name, "project").id, original.id);
  const moved = store.move({ ...move, targetName: "move-target" });
  assert.equal(moved.id, original.id);
  assert.equal(moved.revision, 2);
  assert.throws(() => store.get(input.name, "project"), /no saved workflow/);
  assert.equal(store.get("move-target", "global").script, input.script);
  assert.throws(() => store.move({ ...move, targetName: "another" }), /no saved workflow/);
});

test("portable definitions round-trip metadata, script and validated defaults", () => {
  const input = {
    name: "portable",
    scope: "project",
    description: "Reusable review",
    whenToUse: "Before merging",
    script: workflowFixture("return args.label;"),
    args: { label: { description: "Branch label", type: "string", required: true, default: "main" } },
  };
  const definition = store.save(input);
  const bundle = store.exportDefinition(input.name, input.scope);
  assert.equal(bundle.format, "codex-dynamic-workflow");
  assert.equal(bundle.version, 1);
  assert.equal(bundle.workflow.script, input.script);
  assert.equal(bundle.workflow.whenToUse, input.whenToUse);
  assert.equal(Object.hasOwn(bundle.workflow, "file"), false);
  assert.equal(Object.hasOwn(bundle.workflow, "scope"), false);
  const imported = store.importDefinition(bundle, { scope: "global", name: "portable-copy" });
  assert.notEqual(imported.id, definition.id);
  assert.deepEqual(imported.args, input.args);
  assert.deepEqual(store.validateArgs(imported, {}), { label: "main" });
  assert.throws(() => store.importDefinition({ ...bundle, version: 99 }, { scope: "global" }), /format|version/i);
  assert.throws(() => store.save({
    ...input, name: "bad-default",
    args: { label: { description: "Branch label", type: "string", default: 42 } },
  }), /default.*must be a string/i);
  assert.throws(() => store.save({
    ...input, name: "bad-description",
    args: { label: { type: "string" } },
  }), /description/i);
  assert.throws(() => store.get("bad-default"), /no saved workflow/);
});

test("a failed atomic revision leaves the previous definition available", (t) => {
  const input = { name: "atomic-revision", scope: "project", description: "original", script: workflowFixture("return 1;") };
  const initial = store.save(input);
  const original = fs.readFileSync(initial.file, "utf8");
  const writableFs = createRequire(import.meta.url)("node:fs");
  const rename = writableFs.renameSync;
  const mock = t.mock.method(writableFs, "renameSync", (from, to) => {
    if (to === initial.file) throw new Error("injected replacement failure");
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => store.save({ ...input, overwrite: true, expectedRevision: initial.revision, script: workflowFixture("return 2;") }),
      /injected replacement failure/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(fs.readFileSync(initial.file, "utf8"), original);
  assert.equal(store.get(input.name).revision, initial.revision);
});
