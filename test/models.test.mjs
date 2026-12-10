import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { listCodexModels, readConfigDefaultModel } from "../dist/models.js";
import { Engine } from "../dist/engine.js";
import { Store } from "../dist/store.js";
import { callTool } from "../dist/tools.js";
import { setupStub, makeWorkspace, stubLogPath, workflowFixture } from "./helpers.mjs";

let dir;
let cachePath;
let configPath;
let ws;
let ctx;
const previousEnv = Object.fromEntries(
  ["CODEX_HOME", "CODEX_MODELS_CACHE", "CODEX_BIN", "WF_STUB_LOG"].map((key) => [key, process.env[key]]),
);

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-models-"));
  cachePath = path.join(dir, "models_cache.json");
  configPath = path.join(dir, "config.toml");
  fs.writeFileSync(
    cachePath,
    JSON.stringify({
      fetched_at: "now",
      models: [
        { slug: "gpt-5.4-mini", display_name: "GPT-5.4 mini", description: "subagents", context_window: 400000, visibility: "list", priority: 2 },
        { slug: "gpt-6.2-sol", display_name: "GPT-6.2-Sol", description: "go-to", visibility: "list", priority: 1 },
        { slug: "gpt-secret-internal", display_name: "hidden", visibility: "hidden" },
        { slug: 123 },
      ],
    }),
    "utf8",
  );
  fs.writeFileSync(configPath, 'model = "gpt-5.4-mini"\n\n[profiles.fast]\nmodel = "gpt-6.2-sol"\n', "utf8");
  ws = makeWorkspace("wf-models-tools");
  setupStub(path.join(ws, ".stub"));
  process.env.WF_STUB_LOG = stubLogPath(ws);
  process.env.CODEX_HOME = dir;
  process.env.CODEX_MODELS_CACHE = cachePath;
  ctx = { engine: new Engine(ws), store: new Store(ws) };
});

after(() => {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {}
});

test("the registry is read from codex's local cache, free of charge", () => {
  const reg = listCodexModels({ cachePath, configPath });
  assert.equal(reg.available, true);
  assert.equal(reg.defaultModel, "gpt-5.4-mini");
  assert.deepEqual(
    reg.models.map((m) => m.slug),
    ["gpt-5.4-mini", "gpt-6.2-sol"], // hidden visibility and malformed entries dropped
  );
  assert.equal(reg.models[0].context_window, 400000);
});

test("the default registry and model respect CODEX_HOME", () => {
  delete process.env.CODEX_MODELS_CACHE;
  try {
    const reg = listCodexModels();
    assert.equal(reg.available, true);
    assert.equal(reg.defaultModel, "gpt-5.4-mini");
    assert.deepEqual(reg.models.map((m) => m.slug), ["gpt-5.4-mini", "gpt-6.2-sol"]);
  } finally {
    process.env.CODEX_MODELS_CACHE = cachePath;
  }
});

test("a missing registry degrades gracefully, never blocks a run", () => {
  const reg = listCodexModels({ cachePath: path.join(dir, "nope.json"), configPath });
  assert.equal(reg.available, false);
  assert.match(reg.reason, /no model registry/);
  assert.deepEqual(reg.models, []);
});

test("profiles do not leak into the default model", () => {
  assert.equal(readConfigDefaultModel(configPath), "gpt-5.4-mini");
  assert.equal(readConfigDefaultModel(path.join(dir, "none.toml")), undefined);
});

test("workflow_list_models serves the registry over MCP", async () => {
  const r = JSON.parse((await callTool(ctx, "workflow_list_models", {})).text);
  assert.equal(r.available, true);
  assert.equal(r.defaultModel, "gpt-5.4-mini");
  assert.ok(r.models.some((m) => m.slug === "gpt-5.4-mini"));
});

test("workflow_create flags routed ids the registry does not know", async () => {
  const call = (args) => callTool(ctx, "workflow_create", args).then((r) => JSON.parse(r.text));
  const good = await call({
    name: "known-model",
    script: workflowFixture(`const R = { judge: "gpt-5.4-mini" } as const;\nawait agent("j", { model: model("judge", R) }).ask("probe");\nreturn 1;`),
  });
  assert.equal(good.compiled, true);
  assert.deepEqual(good.summary.models.routed, ["gpt-5.4-mini"]);
  assert.deepEqual(good.summary.models.unknown, []);

  const typo = await call({
    name: "typo-model",
    script: workflowFixture(`await agent("t", { model: "gpt-5.4-mmini" }).ask("probe");\nreturn 1;`),
  });
  assert.deepEqual(typo.summary.models.unknown, ["gpt-5.4-mmini"]);
});
