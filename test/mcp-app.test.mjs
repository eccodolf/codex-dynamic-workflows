import { workflowFixture } from "./helpers.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import vm from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { parseHTML } from "linkedom";
import { Engine } from "../dist/engine.js";

const uri = "ui://codex-dynamic-workflows/run/v1.html";
const mimeType = "text/html;profile=mcp-app";
const extension = "io.modelcontextprotocol/ui";
const entry = path.resolve(process.env.WF_TEST_ENTRY ?? "dist/index.js");
const title = 'Release <img src=x onerror="alert(1)">';

async function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-mcp-app-"));
  const workspace = path.join(temp, "project"), other = path.join(temp, "foreign");
  const home = path.join(temp, "codex"), data = path.join(temp, "data");
  for (const dir of [workspace, other, home]) fs.mkdirSync(dir);
  const runsRoot = path.join(data, "runs");
  const engine = new Engine(workspace, { runsRoot });
  const run = engine.createRun({
    workspace, name: title,
    script: workflowFixture('phase("PRIVATE_PHASE_NAME"); report({private:"PRIVATE_REPORT"}); await artifact.markdown("private", "PRIVATE_ARTIFACT"); return "PRIVATE_RESULT";'),
  });
  const foreign = engine.createRun({ workspace: other, name: "PRIVATE_FOREIGN_TITLE", script: workflowFixture("return 1;") });
  await run.startExecution();
  assert.equal(run.meta.status, "completed");
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map((client) => client.close()));
    assert.equal(path.dirname(fs.realpathSync(temp)), fs.realpathSync(os.tmpdir()));
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return {
    run, foreign, other, workspace,
    async connect({ enabled, supported, explicitWorkspace = true, advertiseRoot = false }) {
      const capabilities = {
        ...(supported ? { extensions: { [extension]: { mimeTypes: [mimeType] } } } : {}),
        ...(advertiseRoot ? { roots: {} } : {}),
      };
      const client = new Client({ name: "workflow-app-test", version: "1.0.0" }, { capabilities });
      if (advertiseRoot) client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(workspace).href }] }));
      const transport = new StdioClientTransport({
        command: process.execPath, args: [entry], cwd: workspace, stderr: "pipe",
        env: {
          ...process.env, CODEX_HOME: home, CODEX_WF_ROOT: explicitWorkspace ? workspace : "", CODEX_WF_DATA_DIR: data,
          CODEX_BIN: path.join(temp, "unexpected-codex-launch.mjs"), CODEX_WF_MCP_APP: enabled ? "1" : "0",
        },
      });
      transport.stderr?.resume();
      clients.push(client);
      await client.connect(transport);
      return client;
    },
  };
}

test("MCP Apps run inspection requires opt-in and keeps the browser viewer available", async (t) => {
  const { run, connect } = await fixture(t);
  const client = await connect({ enabled: false, supported: true });
  const capabilities = client.getServerCapabilities();
  assert.equal(capabilities.resources, undefined);
  assert.equal(capabilities.extensions?.[extension], undefined);
  const { tools } = await client.listTools();
  assert.ok(!tools.some(({ name }) => name === "workflow_inspect"));
  const disabled = await client.callTool({ name: "workflow_inspect", arguments: { run_id: run.id } });
  assert.equal(disabled.isError, true);
  const view = await client.callTool({ name: "workflow_view", arguments: { run_id: run.id } });
  const link = new URL(JSON.parse(view.content[0].text).url);
  assert.equal(link.hostname, "127.0.0.1");
  assert.ok(new URLSearchParams(link.hash.slice(1)).has("token"));
});

test("compatible MCP hosts get a static UI resource and only a scoped run summary", async (t) => {
  const { run, foreign, other, workspace, connect } = await fixture(t);
  const client = await connect({ enabled: true, supported: true, explicitWorkspace: false, advertiseRoot: true });
  assert.ok(client.getServerCapabilities().resources);
  assert.deepEqual(client.getServerCapabilities().extensions?.[extension], {});
  const { tools } = await client.listTools();
  const inspect = tools.find(({ name }) => name === "workflow_inspect");
  assert.equal(inspect?.annotations?.readOnlyHint, true);
  assert.equal(inspect?._meta?.ui.resourceUri, uri);
  assert.equal(inspect._meta.ui.preferredModelDisplayMode, "inline");
  assert.ok(tools.every((tool) => tool._meta?.ui.visibility.join(",") === "model"));
  assert.deepEqual((await client.listResources()).resources.map((item) => [item.uri, item.mimeType]), [[uri, mimeType]]);
  const resource = (await client.readResource({ uri })).contents[0];
  assert.equal(resource.mimeType, mimeType);
  assert.deepEqual(resource._meta.ui.csp, { connectDomains: [], resourceDomains: [], frameDomains: [] });
  assert.doesNotMatch(resource.text, /PRIVATE_|127\.0\.0\.1|https?:\/\//);
  await assert.rejects(client.readResource({ uri: uri + "?run=" + run.id }), /not found/i);
  const inspectRun = (id, args = {}) => client.callTool({
    name: "workflow_inspect", arguments: { run_id: id, ...args },
  });
  const result = await inspectRun(run.id);
  assert.equal(result.isError, false);
  assert.deepEqual(result.structuredContent, {
    run_id: run.id, name: title, status: "completed", execution: "idle",
    phases: 1, questions: 0, continuations: 0, artifacts: 1, agents: 0,
  });
  assert.match(result.content[0].text, /workflow_view/);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|127\.0\.0\.1|token/);
  assert.match((await inspectRun(run.id, { workspace })).content[0].text, /workflow_view/);
  for (const denied of [await inspectRun(foreign.id), await inspectRun(foreign.id, { workspace: other })]) {
    assert.equal(denied.isError, true);
    assert.doesNotMatch(JSON.stringify(denied), /PRIVATE_FOREIGN_TITLE/);
  }
  assert.equal((await inspectRun("../../meta")).isError, true);
});

test("an opted-in MCP client without Apps support gets the text-only fallback", async (t) => {
  const { run, workspace, connect } = await fixture(t);
  const client = await connect({ enabled: true, supported: false, explicitWorkspace: false });
  const inspect = (await client.listTools()).tools.find(({ name }) => name === "workflow_inspect");
  assert.ok(inspect);
  assert.equal(inspect._meta?.ui, undefined);
  assert.deepEqual((await client.listResources()).resources, []);
  const unknown = await client.callTool({ name: inspect.name, arguments: { run_id: run.id } });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /caller workspace is unknown/);
  const result = await client.callTool({ name: inspect.name, arguments: { run_id: run.id, workspace } });
  assert.equal(result.isError, false);
  assert.match(result.content[0].text, new RegExp(run.id));
  assert.match(result.content[0].text, /completed.*workflow_view/s);
});

test("run card receives MCP Apps results from its parent and safely renders them", async (t) => {
  const { run, connect } = await fixture(t);
  const client = await connect({ enabled: true, supported: true });
  const { text } = (await client.readResource({ uri })).contents[0];
  const { document } = parseHTML(text);
  const sent = [];
  let listener;
  const parent = { postMessage: (message) => sent.push(JSON.parse(JSON.stringify(message))) };
  const window = {
    parent,
    addEventListener(type, receive) { if (type === "message") listener = receive; },
    removeEventListener() { listener = undefined; },
  };
  const script = document.querySelector("script").textContent;
  const csp = document.querySelector("meta[http-equiv=Content-Security-Policy]").getAttribute("content");
  assert.ok(csp.includes("script-src 'sha256-" + createHash("sha256").update(script).digest("base64") + "'"));
  vm.runInNewContext(script, { document, window });
  assert.equal(sent[0].method, "ui/initialize");
  assert.equal(sent[0].params.protocolVersion, "2026-01-26");
  assert.deepEqual(sent[0].params.appCapabilities.availableDisplayModes, ["inline"]);
  const post = (data, source = parent) => listener({ source, origin: "https://host.example", data: { jsonrpc: "2.0", ...data } });
  const result = await client.callTool({ name: "workflow_inspect", arguments: { run_id: run.id } });
  post({ method: "ui/notifications/tool-result", params: result });
  assert.ok(!document.body.textContent.includes(title));
  post({ id: sent[0].id, result: { protocolVersion: "2026-01-26" } }, {});
  assert.equal(sent.length, 1);
  post({ id: sent[0].id, result: { protocolVersion: "2026-01-26" } });
  assert.equal(sent[1].method, "ui/notifications/initialized");
  post({ method: "ui/notifications/tool-result", params: result }, {});
  assert.ok(!document.body.textContent.includes(title));
  post({ method: "ui/notifications/tool-result", params: result });
  assert.ok(document.body.textContent.includes(title));
  assert.ok(document.body.textContent.includes(run.id));
  assert.equal(document.querySelector("img"), null);
  assert.ok(!sent.some(({ method }) => method === "tools/call"));
  post({ id: 2, method: "ui/resource-teardown" });
  assert.equal(sent.at(-1).id, 2);
  assert.deepEqual(sent.at(-1).result, {});
  assert.equal(listener, undefined);
});
