import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setupStub, makeWorkspace, stubLogPath, waitFor, workflowFixture } from "./helpers.mjs";

let ws;
let server;
let serverInfo;
let nextId = 1;
const pending = new Map();
let buffer = "";

function send(method, params) {
  const id = nextId++;
  const message = { jsonrpc: "2.0", id, method, params };
  server.stdin.write(JSON.stringify(message) + "\n");
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${method} response`));
      }
    }, 20000);
  });
}

before(async () => {
  ws = makeWorkspace("wf-server");
  setupStub(path.join(ws, ".stub"));
  process.env.WF_STUB_LOG = stubLogPath(ws);
  const codexHome = path.join(ws, "codex-home");
  fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(codexHome, "config.toml"), 'model = "fixture-default-model"\n');
  fs.writeFileSync(path.join(codexHome, "models_cache.json"), JSON.stringify({
    models: [{ slug: "fixture-default-model", visibility: "list" }],
  }));
  server = spawn(process.execPath, [path.resolve("dist/index.js")], {
    env: { ...process.env, CODEX_HOME: codexHome, CODEX_MODELS_CACHE: path.join(codexHome, "models_cache.json"), CODEX_WF_ROOT: ws },
    stdio: ["pipe", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const waiter = pending.get(msg.id);
          pending.delete(msg.id);
          waiter.resolve(msg);
        }
      } catch {
        // non-JSON noise on stdout
      }
    }
  });
  server.stderr.on("data", () => undefined);
  const init = await send("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  });
  assert.ok(init.result);
  serverInfo = init.result.serverInfo;
  server.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
});

after(() => {
  server.kill();
  delete process.env.WF_STUB_LOG;
  try { fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
});

const callTool = async (name, args) => send("tools/call", { name, arguments: args });

test("the standalone bundle advertises the package version over MCP", () => {
  const manifest = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"));
  assert.equal(serverInfo.version, manifest.version);
});

test("tools/list exposes the workflow tool surface over MCP", async () => {
  const res = await send("tools/list", {});
  const names = res.result.tools.map((t) => t.name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.includes("workflow_create"));
  assert.ok(names.includes("workflow_wait"));
  assert.ok(names.includes("workflow_pause"));
  assert.ok(names.includes("workflow_apply"));
  assert.ok(names.includes("workflow_list_models"));
  assert.ok(res.result.tools.every((t) => t.inputSchema && t.description));
});

test("workflow_list_models reads the isolated Codex home over JSON-RPC", async () => {
  const res = await callTool("workflow_list_models", {});
  assert.equal(res.result.isError, false);
  const registry = JSON.parse(res.result.content[0].text);
  assert.equal(registry.available, true);
  assert.equal(registry.defaultModel, "fixture-default-model");
  assert.deepEqual(registry.models.map((m) => m.slug), ["fixture-default-model"]);
});

test("a full run over JSON-RPC: create → start → wait → completed", async () => {
  const created = await callTool("workflow_create", {
    name: "rpc",
    script: workflowFixture(`
interface Verdict { approved: boolean; feedback?: string }
phase("Judge over RPC");
const v = await agent("rpc-judge").ask<Verdict>("judge over rpc");
return { approved: v.approved };
`),
  });
  const createdBody = JSON.parse(created.result.content[0].text);
  assert.equal(createdBody.compiled, true);
  assert.ok(createdBody.run_id);

  const started = await callTool("workflow_start", { run_id: createdBody.run_id });
  const startedBody = JSON.parse(started.result.content[0].text);
  assert.equal(startedBody.started, true);
  const dashboard = new URL(startedBody.dashboardUrl);
  assert.equal(dashboard.hostname, "127.0.0.1");
  assert.equal(new URLSearchParams(dashboard.hash.slice(1)).get("run"), createdBody.run_id);
  const live = await fetch(new URL("/api/snapshot?" + dashboard.hash.slice(1), dashboard));
  assert.equal(live.status, 200);
  const manifest = JSON.parse(fs.readFileSync("plugin.json", "utf8"));
  assert.equal(manifest.extensions["com.openai"].hooks, undefined, "The dashboard hook must have an independent package.");
  const marketplace = JSON.parse(fs.readFileSync(".agents/plugins/marketplace.json", "utf8"));
  const entry = marketplace.plugins.find(({ name }) => name === "codex-dynamic-workflows-dashboard");
  assert.equal(entry?.source.source, "local");
  const dashboardRoot = path.resolve(entry.source.path);
  assert.notEqual(dashboardRoot, process.cwd(), "The dashboard package must exclude the main plugin files.");
  const dashboardManifest = JSON.parse(fs.readFileSync(path.join(dashboardRoot, "plugin.json"), "utf8"));
  assert.equal(dashboardManifest.name, entry.name);
  assert.match(dashboardManifest.version, /^\d+\.\d+\.\d+$/);
  const hookConfig = JSON.parse(fs.readFileSync(path.join(dashboardRoot, dashboardManifest.extensions["com.openai"].hooks), "utf8"));
  assert.match("mcp__dynamic_workflows__workflow_start", new RegExp(hookConfig.hooks.PostToolUse[0].matcher));
  const hookInput = { tool_input: { run_id: createdBody.run_id }, tool_response: started.result };
  const hookPath = path.join(dashboardRoot, "hooks", "workflow-dashboard.mjs");
  const hookOutput = (input) => execFileSync(process.execPath, [hookPath], {
    encoding: "utf8", input: JSON.stringify(input),
  });
  assert.deepEqual(JSON.parse(hookOutput(hookInput)), { systemMessage: `Workflow dashboard: ${dashboard}` });
  assert.equal(hookOutput({ ...hookInput, tool_input: { run_id: "wf-different" } }), "");

  let status = "running";
  for (let i = 0; i < 25 && !["completed", "errored", "stopped", "superseded"].includes(status); i++) {
    const waited = await callTool("workflow_wait", { run_id: createdBody.run_id, timeout_ms: 500 });
    status = JSON.parse(waited.result.content[0].text).status;
  }
  const snap = await callTool("workflow_status", { run_id: createdBody.run_id });
  const body = JSON.parse(snap.result.content[0].text);
  assert.equal(status, "completed", JSON.stringify(body.error));
  assert.deepEqual(body.result, { approved: true });
  assert.deepEqual(body.phases, ["Judge over RPC"]);
  assert.ok(fs.existsSync(body.scriptPath));
});

test("the standalone bundle serves its authenticated graph and live chart viewer", async () => {
  const created = await callTool("workflow_create", { name: "viewer-rpc", auto_confirm: true, script: workflowFixture(`
phase("Report");
await artifact.chart("perf", { x: { field: "round" }, y: { field: "ms" } });
report({ round: 1, ms: 8 }, "perf");
report({ round: 2, ms: 4 }, "perf");
return 1;
`) });
  const id = JSON.parse(created.result.content[0].text).run_id;
  assert.ok(id);
  const status = await callTool("workflow_wait", { run_id: id, timeout_ms: 1000 });
  assert.equal(JSON.parse(status.result.content[0].text).status, "completed");
  const viewed = await callTool("workflow_view", { run_id: id });
  assert.equal(viewed.result.isError, false);
  const link = new URL(JSON.parse(viewed.result.content[0].text).url);
  assert.equal(link.hostname, "127.0.0.1");
  const snapshot = await fetch(new URL("/api/snapshot?" + link.hash.slice(1), link));
  assert.equal(snapshot.status, 200);
  const data = await snapshot.json();
  assert.equal(data.phaseGraph.nodes[0].id, "Report");
  assert.deepEqual(data.dashboards[0].points, [{ label: "1", value: 8 }, { label: "2", value: 4 }]);
  const page = await fetch(new URL("/", link));
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
});

test("tool errors come back as isError with a message", async () => {
  const res = await callTool("workflow_status", { run_id: "wf-does-not-exist" });
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /no workflow run/);
});
