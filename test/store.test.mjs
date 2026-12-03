import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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
  store.save({ name: "pr-review", description: "Reviews a PR", script: "return 1;", scope: "project" });
  store.save({ name: "global-thing", description: "Works anywhere", script: "return 2;", scope: "global" });
  const { workflows, invalid } = store.list();
  assert.equal(invalid.length, 0);
  const names = workflows.map((w) => w.name);
  assert.deepEqual(names, ["global-thing", "pr-review"]);
  assert.equal(workflows.find((w) => w.name === "pr-review").scope, "project");
});

test("save rejects bad names and refuses to overwrite silently", () => {
  assert.throws(() => store.save({ name: "no spaces!", description: "x", script: "", scope: "project" }), /name must be/);
  store.save({ name: "dup", description: "first", script: "return 1;", scope: "project" });
  assert.throws(() => store.save({ name: "dup", description: "second", script: "return 2;", scope: "project" }), /already exists/);
  store.save({ name: "dup", description: "second", script: "return 2;", scope: "project", overwrite: true });
  assert.equal(store.get("dup").description, "second");
});

test("project shadows a global with the same name", () => {
  store.save({ name: "shadow", description: "global", script: "return 'g';", scope: "global" });
  store.save({ name: "shadow", description: "project", script: "return 'p';", scope: "project" });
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
