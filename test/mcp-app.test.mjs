import { workflowFixture } from "./helpers.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { parseHTML } from "linkedom";
import { Engine } from "../dist/engine.js";
import { inspectionResult, MCP_APP_CONTENT } from "../dist/mcp-app.js";

const uri = "ui://codex-dynamic-workflows/run/v9.html";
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
    engine, run, foreign, home, other, workspace,
    async connect({ enabled, supported, explicitWorkspace = true, advertiseRoot = false, clientName = "workflow-app-test" }) {
      const capabilities = {
        ...(supported ? { extensions: { [extension]: { mimeTypes: [mimeType] } } } : {}),
        ...(advertiseRoot ? { roots: {} } : {}),
      };
      const client = new Client({ name: clientName, version: "1.0.0" }, { capabilities });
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

test("compatible MCP hosts get the widget and the latest run scoped to the current project", async (t) => {
  const { run, foreign, other, workspace, connect } = await fixture(t);
  const client = await connect({ enabled: true, supported: true, explicitWorkspace: false, advertiseRoot: true });
  assert.ok(client.getServerCapabilities().resources);
  assert.deepEqual(client.getServerCapabilities().extensions?.[extension], {});
  const { tools } = await client.listTools();
  const inspect = tools.find(({ name }) => name === "workflow_inspect");
  assert.equal(inspect?.annotations?.readOnlyHint, true);
  assert.equal(inspect?._meta?.ui.resourceUri, uri);
  assert.equal(inspect._meta.ui.preferredModelDisplayMode, "inline");
  assert.deepEqual(inspect._meta.ui.visibility, ["model", "app"]);
  assert.ok(tools.filter((tool) => tool !== inspect).every((tool) => tool._meta?.ui.visibility.join(",") === "model"));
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
  const { visits } = result.structuredContent.diagram;
  assert.ok(visits.length <= 1 && visits.every(v => v.name === "0" && v.visitId));
  assert.deepEqual(result.structuredContent, {
    run_id: run.id, name: title, status: "completed", execution: "idle",
    phases: 1, questions: 0, continuations: 0, artifacts: 1, agents: 0,
    runs: [{ run_id: run.id, name: title, status: "completed", createdAt: run.meta.createdAt,
      estimatedUSD: 0, progress: { total: 0, done: 0, failed: 0, usage: 0 } }],
    diagram: { nodes: [{ id: "0", label: "PRIVATE_PHASE_NAME", state: "settled", agentCount: 0 }], edges: [], visits },
    timeline: [{ phaseId:"0", label: "PRIVATE_PHASE_NAME", state: "settled", dependencies: [], agents: [] }],
    timelineTruncated: false,
  });
  const project = await client.callTool({ name: "workflow_inspect", arguments: {} });
  assert.deepEqual(project.structuredContent, result.structuredContent);
  assert.match(result.content[0].text, /workflow_view/);
  assert.doesNotMatch(result.content[0].text, /PRIVATE_|127\.0\.0\.1|token/);
  assert.doesNotMatch(JSON.stringify(result.structuredContent), /PRIVATE_REPORT|PRIVATE_RESULT|PRIVATE_ARTIFACT|PRIVATE_FOREIGN_TITLE|127\.0\.0\.1|token/);
  assert.match((await inspectRun(run.id, { workspace })).content[0].text, /workflow_view/);
  for (const denied of [await inspectRun(foreign.id), await inspectRun(foreign.id, { workspace: other })]) {
    assert.equal(denied.isError, true);
    assert.doesNotMatch(JSON.stringify(denied), /PRIVATE_FOREIGN_TITLE/);
  }
  assert.equal((await inspectRun("../../meta")).isError, true);
});

test("the desktop diagram carries recorded pass numbers and excludes raw branch conditions", async t => {
  const { engine, workspace, connect } = await fixture(t);
  const run = engine.createRun({ workspace, name:"Loop", script:workflowFixture(`
    for (let i=0; i<3; i++) {
      phase("Edit");
      if (i===0 || args.PRIVATE_CHOICE) continue;
      phase("Review");
      if (i===2) break;
    }
    phase("Done");
    return true;
  `) });
  await run.startExecution();
  assert.equal(run.meta.status, "completed");
  const client = await connect({ enabled:true, supported:true });
  const result = await client.callTool({ name:"workflow_inspect", arguments:{ run_id:run.id } });
  const { diagram } = result.structuredContent;
  assert.deepEqual(diagram.visits.filter(v => v.iteration).map(v => [v.name,v.iteration]), [["0",1],["0",2],["1",2],["0",3],["1",3]]);
  assert.equal(diagram.nodes[0].hint, "Ветвление");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_CHOICE/);
});

test("Desktop switches between its compact list and the selected pass's live timeline", () => {
  const { document } = parseHTML(MCP_APP_CONTENT.text);
  let listen;
  const parent = { postMessage() {} };
  const window = { parent, addEventListener(_, handler) { listen = handler; } };
  vm.runInNewContext(document.querySelector("script").textContent, { document, window, clearTimeout });
  const post = data => listen({ source:parent, origin:"https://host.example", data:{ jsonrpc:"2.0", ...data } });
  post({ id:1, result:{ protocolVersion:"2026-01-26" } });
  const summary = {
    run_id:"wf-one", name:"One", status:"completed", runs:[{ run_id:"wf-one", name:"One", estimatedUSD:0.2345 }],
    diagram:{ nodes:[{ id:"0", label:"Check", state:"settled" }], edges:[],
      visits:[1, 2].map(i => ({ name:"0", loop:1, iteration:i, visitId:"v" + i })) },
    timeline:[{ phaseId:"0", label:"Check", dependencies:[], agents:[1, 2].map(i =>
      ({ askId:"ask" + i, visitId:"v" + i, state:"completed", name:"worker <img> " + i, attempt:1 })) }],
    attempts:[1, 2].map(i => ({ phase:"0", askId:"ask" + i, executionId:"exec", attempt:1,
      visitId:"v" + i, state:"completed", queuedMs:i * 100, startMs:i * 100 + 10, endMs:i * 100 + 60 })),
    usageBreakdown:{ tokens:30, cachedTokens:5, byPhase:[{ phase:"0", tokens:30 }], byVisit:[], byModel:[] },
  };
  const show = () => post({ method:"ui/notifications/tool-result", params:{ structuredContent:summary } });
  const mode = displayMode => post({ method:"ui/notifications/host-context-changed", params:{ displayMode } });
  show();
  const chart = document.getElementById("gantt"), compact = document.getElementById("timeline");
  assert.ok(chart, "attempt timeline");
  assert.ok(chart.hidden && !compact.hidden);
  document.querySelector("#passes button:nth-child(2)").click();
  mode("fullscreen");
  assert.ok(!chart.hidden && compact.hidden);
  assert.match(chart.textContent, /worker <img> 1/);
  assert.doesNotMatch(chart.textContent, /worker <img> 2/);
  assert.equal(chart.querySelector("img"), null);
  assert.equal(chart.dataset.spanMs, "60");
  assert.match(document.getElementById("usage-breakdown").textContent, /0[.,]2345.*30.*5.*Check/s);
  chart.querySelector("button[data-ask]").click();
  assert.ok(document.querySelector('[data-phase="0"].selected'));
  summary.attempts[0].endMs += 15;
  summary.usageBreakdown.tokens = 37;
  show();
  assert.equal(chart.dataset.spanMs, "75");
  assert.match(document.getElementById("usage-breakdown").textContent, /37/);
  mode("inline");
  assert.ok(chart.hidden && !compact.hidden);
  assert.equal(compact.querySelector('[aria-pressed=true]').dataset.ask, "ask1");
});

test("attempt metrics use opaque identifiers and keep full totals in a bounded inspection", async t => {
  const { engine, workspace, connect } = await fixture(t);
  const run = engine.createRun({ workspace, name: "Metrics", script: workflowFixture('phase("Review"); return 1;') });
  const attempts = [];
  for (let i = 0; i < 130; i++) {
    const identity = {
      executionId: "PRIVATE_EXEC", askId: "PRIVATE_ASK" + i, attempt: 1, visitId: "PRIVATE_VISIT" + i,
      phase: "Review", model: i === 129 ? "C:\\PRIVATE_MODEL" : "fixture-model", tokens: 10, cachedTokens: 2,
    };
    run.journal.append({ k: "usage", ...identity });
    attempts.push({ ...identity, state: "completed", queuedMs: 1, startMs: 2, endMs: 3, prompt: "PRIVATE_PROMPT" });
  }
  run.journal.close();
  fs.writeFileSync(path.join(run.dir, "activity.json"), JSON.stringify({ version: 1, agents: [], attempts }));
  const client = await connect({ enabled: true, supported: true });
  const result = await client.callTool({ name: "workflow_inspect", arguments: { run_id: run.id } });
  const summary = result.structuredContent;
  assert.equal(summary.timelineTruncated, true);
  assert.equal(summary.attempts.length, 96);
  assert.equal(summary.usageBreakdown.byVisit.length, 128);
  assert.equal(summary.usageBreakdown.tokens, 1300);
  assert.equal(summary.usageBreakdown.cachedTokens, 260);
  assert.equal(summary.usageBreakdown.byPhase[0].phase, "0");
  assert.equal(summary.usageBreakdown.byVisit.at(-1).visitId, summary.attempts.at(-1).visitId);
  assert.equal(summary.attempts.at(-1).endMs, 3);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
});

test("Desktop links opaque calls to nested passes and keeps the project table independent", () => {
  const { document } = parseHTML(MCP_APP_CONTENT.text);
  let listen;
  const parent = { postMessage() {} };
  const window = { parent, addEventListener(_, handler) { listen = handler; } };
  vm.runInNewContext(document.querySelector("script").textContent, { document, window, clearTimeout });
  const post = data => listen({ source:parent, origin:"https://host.example", data:{ jsonrpc:"2.0", ...data } });
  post({ id:1, result:{ protocolVersion:"2026-01-26" } });
  const meta = { id:"wf-one", name:"One", status:"completed", createdAt:new Date().toISOString() };
  const other = { ...meta, id:"wf-two", name:"Two", status:"waiting_holes", pauseState:"paused" };
  const agents = [1, 2].map(i => ({
    phase:"Test", agent:"worker " + i, state:i === 2 ? "completed" : "running", attempt:1,
    id:"PRIVATE_ASK" + i, visitId:"PRIVATE_VISIT" + i, prompt:"PRIVATE_PROMPT",
  }));
  const attempts = agents.map(({ id, visitId, phase, state, attempt }) => ({
    executionId:"PRIVATE_EXEC", askId:id, visitId, phase, state, attempt, tokens:10,
  }));
  const snapshot = {
    monitor:{ agentsDiscarded:0, agents, attempts, attemptsDiscarded:0 },
    usageBreakdown:{ tokens:20, cachedTokens:0, byPhase:[{ phase:"Test", tokens:20 }],
      byVisit:attempts.map(({ visitId, tokens }) => ({ visitId, tokens })), byModel:[{ tokens:20 }] },
    phaseGraph:{ nodes:["Test","Review"].map(id => ({ id, label:id, state:"settled" })),
      edges:[{ from:"Test", to:"Review", kind:"control" }] },
    phaseInstances:[1, 2].map(i => ({
      name:"Test", visitId:"PRIVATE_VISIT" + i, loop:20, iteration:1, exitReason:"continue", branchId:"if-1-else",
      loopPath:[{ loop:10, iteration:i }, { loop:20, iteration:1 }],
    })),
  };
  function show(current = meta) {
    const params = inspectionResult({ id:current.id, meta:current, snapshot:() => snapshot }, [meta, other]);
    assert.equal(params.structuredContent.runs[1].pauseState, "paused");
    assert.doesNotMatch(JSON.stringify(params), /PRIVATE_/);
    post({ method:"ui/notifications/tool-result", params });
    return params.structuredContent;
  }
  meta.forecast = { minutes:2, tokens:100, private:"PRIVATE_META",
    historical:{ count:9, p50Ms:5000, p50Tokens:52, extra:"PRIVATE_FORECAST" } };
  meta.progress = { total:2, usage:20 };
  snapshot.durationMs = 7000;
  snapshot.integration = { status:"approved", digest:"f".repeat(64), files:["PRIVATE_FILE"], feedback:"PRIVATE_VERDICT" };
  snapshot.phaseGraph.nodes[0].writeWaits = ["PRIVATE_VISIT2"];
  const { diagram, timeline, attempts: projected, usageBreakdown } = show();
  assert.match(document.getElementById("graph").textContent, /путь занят/i);
  assert.deepEqual(diagram.nodes[0].writeWaits, [diagram.visits[1].visitId]);
  delete snapshot.phaseGraph.nodes[0].writeWaits;
  show();
  assert.doesNotMatch(document.getElementById("graph").textContent, /путь занят/i);
  const forecast = document.getElementById("forecast");
  const patch = document.getElementById("integration");
  assert.match(patch.textContent, /одобрен.*подтвержден.*1.*ffffffffffff/i);
  assert.equal(patch.querySelector("button"), null);
  delete snapshot.integration;
  assert.match(forecast.textContent, /9.*5 с.*52.*Факт.*7 с.*20/);
  assert.doesNotMatch(forecast.textContent, /p90/);
  const right = timeline[0].agents[1];
  assert.ok(right.askId && right.visitId);
  assert.equal(timeline[0].phaseId, diagram.nodes[0].id);
  assert.equal(right.visitId, diagram.visits[1].visitId);
  assert.equal(projected[1].askId, right.askId);
  assert.equal(projected[1].visitId, right.visitId);
  assert.equal(projected[1].phase, timeline[0].phaseId);
  assert.equal(usageBreakdown.byVisit[1].visitId, right.visitId);
  assert.notEqual(right.askId, timeline[0].agents[0].askId);
  document.getElementById("graph-actual").click();
  assert.equal(document.querySelector(".edge"), null, "parallel completions are not a path");
  document.querySelector("#passes button:nth-child(3)").click();
  const rows = () => Array.from(document.querySelectorAll("#timeline [data-ask]"), button => button.dataset.ask);
  assert.deepEqual(rows(), [right.askId]);
  assert.match(document.getElementById("route").textContent, /2\.1.*continue/);
  assert.equal(document.querySelectorAll("#history-runs tr").length, 2);
  document.querySelector("#timeline [data-ask]").click();
  assert.ok(document.querySelector('[data-phase="0"].selected'));
  snapshot.monitor.agents.reverse();
  show();
  assert.equal(patch.hidden, true);
  assert.deepEqual(rows(), [right.askId]);
  assert.equal(document.querySelector("#timeline [data-ask]").getAttribute("aria-pressed"), "true");
  document.getElementById("graph-reset").click();
  assert.equal(rows().length, 2);
  const enter = new document.defaultView.Event("keydown", { bubbles:true, cancelable:true });
  enter.key = " ";
  document.querySelector('[data-phase="0"]').dispatchEvent(enter);
  assert.ok(document.querySelector('[data-phase="0"].selected'));
  show(other);
  assert.equal(forecast.hidden, true);
  assert.equal(document.querySelector(".phase-node.selected"), null);
  assert.equal(document.querySelectorAll("#history-runs tr").length, 2);
  document.getElementById("theme-toggle").click();
  assert.equal(document.documentElement.dataset.theme, "light");
  Object.assign(agents[0], { history:"replayed", attempt:2, visitId:"PRIVATE_REPLAY" });
  snapshot.phaseInstances[1].visitId = "PRIVATE_REPLAY";
  show(other);
  document.querySelector("#passes button:nth-child(3)").click();
  assert.match(document.getElementById("timeline").textContent, /восстановлен/i);
  post({ method:"ui/notifications/host-context-changed", params:{ displayMode:"fullscreen" } });
  const replay = document.querySelector("#gantt .gantt-row");
  assert.match(replay.textContent, /восстановлен/i);
  assert.doesNotMatch(replay.textContent, /№/);
  assert.equal(replay.querySelector("rect"), null);
  post({ method:"ui/notifications/host-context-changed", params:{ displayMode:"inline" } });
  snapshot.phaseGraph.nodes.push(...Array.from({ length:20 }, (_, i) => ({ id:String(i), label:String(i) })));
  snapshot.phaseInstances.push(...Array.from({ length:129 }, (_, i) => ({
    name:"Review", visitId:"PRIVATE_" + i, loop:10, iteration:i + 3, previousVisitId:"PRIVATE_" + (i - 1),
    branchId:"PRIVATE_BRANCH", exitReason:"PRIVATE_REASON",
  })));
  snapshot.monitor.agents.push(...Array.from({ length:60 }, (_, i) => ({
    phase:"Review", agent:"review", state:"completed", id:"PRIVATE_" + i, visitId:"PRIVATE_" + i,
  })));
  const limited = show(other);
  assert.equal(limited.diagram.nodes.length, 16);
  assert.equal(limited.diagram.visits.length, 128);
  assert.equal(limited.timeline.flatMap(stage => stage.agents).length, 48);
  assert.ok(limited.timelineTruncated);
  assert.match(document.getElementById("graph-note").textContent, /неполн|сокращ/i);
  assert.doesNotMatch(document.getElementById("graph").textContent, /Пропуск/);
  document.querySelector("#passes button:nth-child(2)").click();
  snapshot.phaseInstances.push({ name:"Review", visitId:"PRIVATE_LAST", loop:10, iteration:160 });
  show(other);
  assert.match(document.getElementById("graph-note").textContent, /нет в снимке/);
  assert.deepEqual(rows(), []);
});

test("the widget can open without an existing run", async (t) => {
  const { other, connect } = await fixture(t);
  const client = await connect({ enabled: true, supported: true, explicitWorkspace: false });
  const workspace = fs.mkdtempSync(path.join(other, "empty-"));
  const result = await client.callTool({ name: "workflow_inspect", arguments: { workspace } });
  assert.equal(result.isError, false);
  assert.deepEqual(result.structuredContent, { runs: [] });
});

test("the widget groups recorded agent requests under their phase without exposing their messages", async (t) => {
  const { engine, workspace, connect } = await fixture(t);
  const run = engine.createRun({ workspace, name: "Phases", script: workflowFixture(`
phase("Prepare"); const input = await agent("prepare").ask("prepare input");
phase("Review"); return await agent("reviewer").ask(input);
`) });
  run.journal.append({ k: "phase", name: "Review", seq: 1 });
  run.journal.append({ k: "ask", key: "review", agent: "reviewer", phase: "Review", seq: 1, prompt: "PRIVATE_PROMPT", result: "PRIVATE_RESULT" });
  run.journal.close();
  const client = await connect({ enabled: true, supported: true });
  const result = await client.callTool({ name: "workflow_inspect", arguments: { run_id: run.id } });
  const timeline = result.structuredContent.timeline;
  assert.deepEqual(timeline.map(({ label }) => label), ["Prepare", "Review"]);
  assert.ok(timeline[1].dependencies.some(({ label }) => label === "Prepare"));
  const {askId} = timeline[1].agents[0];
  assert.match(askId, /^[a-f0-9]{20}$/);
  assert.deepEqual(timeline[1].agents, [{ name: "reviewer", state: "completed", askId, attempt:0 }]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PROMPT|PRIVATE_RESULT/);
});

test("the opted-in Codex client can read widget resources without advertising the MIME extension", async (t) => {
  const { connect } = await fixture(t);
  const client = await connect({ enabled: true, supported: false, clientName: "codex-mcp-client" });
  const tool = (await client.listTools()).tools.find(({ name }) => name === "workflow_inspect");
  assert.equal(tool?._meta?.ui.resourceUri, uri);
  assert.equal((await client.readResource({ uri })).contents[0].mimeType, mimeType);
});


test("the Codex client inspects its own thread workspace without tool arguments", async (t) => {
  const { connect, run, home, workspace, other } = await fixture(t);
  const threadId = "01992222-abcd-7890-8123-456789abcdef";
  const foreignId = "01992222-abcd-7891-8123-456789abcdef";
  const db = new DatabaseSync(path.join(home, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT NOT NULL)");
  const insert = db.prepare("INSERT INTO threads VALUES (?, ?)");
  insert.run(threadId, path.toNamespacedPath(workspace));
  insert.run(foreignId, other);
  db.close();

  const codex = await connect({ enabled: true, supported: false, explicitWorkspace: false, clientName: "codex-mcp-client" });
  const call = (client, thread, args = {}) => client.callTool({
    name: "workflow_inspect", arguments: args, _meta: { threadId: thread },
  });
  const initial = await call(codex, threadId);
  assert.equal(initial.structuredContent?.run_id, run.id, initial.content[0]?.text);
  assert.equal((await call(codex, threadId, { run_id: run.id })).structuredContent?.run_id, run.id);
  assert.equal((await call(codex, threadId, { workspace: other })).isError, true);
  assert.equal((await call(codex, foreignId, { run_id: run.id })).isError, true);
  assert.equal((await call(codex, "01992222-abcd-7892-8123-456789abcdef")).isError, true);
  assert.equal((await call(codex, "../other")).isError, true);

  const otherClient = await connect({ enabled: true, supported: true, explicitWorkspace: false });
  assert.equal((await call(otherClient, threadId)).isError, true);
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

test("the widget refreshes the project list and selects another run through its parent", async (t) => {
  const { engine, run, workspace, connect } = await fixture(t);
  const client = await connect({ enabled: true, supported: true });
  const { text, _meta } = (await client.readResource({ uri })).contents[0];
  assert.deepEqual(_meta["openai/ui"], {
    availableDisplayModes: ["inline", "fullscreen"], preferredDisplayMode: "inline",
  });
  const { document } = parseHTML(text);
  const sent = [];
  const timers = new Map();
  let nextTimer = 0;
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
  vm.runInNewContext(script, {
    document, window,
    setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
  });
  assert.equal(sent[0].method, "ui/initialize");
  assert.equal(sent[0].params.protocolVersion, "2026-01-26");
  assert.deepEqual(sent[0].params.appCapabilities.availableDisplayModes, ["inline", "fullscreen"]);
  const post = (data, source = parent) => listener({ source, origin: "https://host.example", data: { jsonrpc: "2.0", ...data } });
  const result = await client.callTool({ name: "workflow_inspect", arguments: { run_id: run.id } });
  post({ method: "ui/notifications/tool-result", params: result });
  assert.ok(!document.body.textContent.includes(title));
  post({ id: sent[0].id, result: { protocolVersion: "2026-01-26" } }, {});
  assert.equal(sent.length, 1);
  post({ id: sent[0].id, result: {
    protocolVersion: "2026-01-26",
    hostContext: { displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"] },
  } });
  assert.equal(sent[1].method, "ui/notifications/initialized");
  post({ method: "ui/notifications/tool-result", params: result }, {});
  assert.ok(!document.body.textContent.includes(title));
  post({ method: "ui/notifications/tool-input", params: { arguments: { run_id: run.id, workspace } } });
  post({ method: "ui/notifications/tool-result", params: result });
  assert.ok(document.body.textContent.includes(title));
  assert.ok(document.body.textContent.includes(run.id));
  assert.match(document.getElementById("timeline").textContent, /PRIVATE_PHASE_NAME.*Завершён/s);
  assert.equal(document.querySelector("img"), null);
  assert.ok(!sent.some(({ method }) => method === "tools/call"));

  assert.equal(document.querySelector("#history-runs .run-title").textContent, title);
  document.getElementById("theme-toggle").click();
  assert.equal(document.documentElement.dataset.theme, "light");
  document.querySelector("[data-phase]").dispatchEvent(new document.defaultView.Event("click"));
  assert.match(document.getElementById("phase-detail").textContent, /PRIVATE_PHASE_NAME/);
  const modeButton = document.getElementById("display-mode");
  assert.equal(document.body.dataset.displayMode, "inline");
  assert.equal(modeButton.hidden, false);
  assert.equal(sent.at(-1).method, "ui/notifications/initialized");
  modeButton.click();
  const refused = sent.at(-1);
  assert.equal(refused.method, "ui/request-display-mode");
  assert.deepEqual(refused.params, { mode: "fullscreen" });
  post({ id: refused.id, result: { mode: "inline" } });
  assert.equal(document.body.dataset.displayMode, "inline");
  assert.equal(modeButton.disabled, false);

  post({ method: "ui/notifications/tool-input", params: { arguments: { run_id: run.id, workspace, fullscreen: true } } });
  const expand = sent.at(-1);
  assert.equal(expand.method, "ui/request-display-mode");
  assert.deepEqual(expand.params, { mode: "fullscreen" });
  post({ id: expand.id, result: { mode: "fullscreen" } });
  assert.equal(document.body.dataset.displayMode, "fullscreen");
  assert.equal(document.getElementById("run-id").textContent, run.id);

  const next = engine.createRun({ workspace, name: "Second run", script: workflowFixture("return 2;") });
  const refresh = document.getElementById("refresh");
  const table = document.getElementById("history-runs");
  refresh.click();
  const update = sent.at(-1);
  assert.equal(update.method, "tools/call");
  assert.deepEqual(update.params.arguments, { run_id: run.id, workspace });
  const updated = await client.callTool(update.params);
  post({ id: update.id, result: updated });
  assert.equal(table.querySelectorAll("button").length, 2);
  assert.equal(document.getElementById("run-id").textContent, run.id);

  const target = Array.from(document.querySelectorAll("#history-runs button")).find(button => button.textContent === "Second run");
  target.click();
  const select = sent.at(-1);
  assert.deepEqual(select.params.arguments, { run_id: next.id, workspace });
  post({ id: update.id, result: updated });
  post({ id: select.id, result: await client.callTool(select.params) });
  assert.equal(document.getElementById("run-id").textContent, next.id);
  assert.match(document.getElementById("message").textContent, /Ожидает подтверждения/);
  refresh.click();
  post({ id: sent.at(-1).id, result: { isError: true } });
  assert.match(document.getElementById("notice").textContent, /Не удалось обновить/);
  assert.equal(table.querySelector("[aria-current=true]").dataset.run, next.id);
  assert.equal(refresh.disabled, false);

  const running = {
    ...updated,
    structuredContent: {
      ...updated.structuredContent,
      status: "running", execution: "other_session", pauseState: "paused",
      timeline: [{ label: "Review", state: "active", dependencies: [{ label: "Prepare", kind: "data" },
        { label: "Prepare", kind: "control" }, { label: "Prepare", kind: "loop" }],
        agents: [{ name: "reviewer <img>", state: "running" }, { name: "checker", state: "queued" }] }],
    },
  };
  post({ method: "ui/notifications/tool-result", params: running });
  assert.match(document.getElementById("message").textContent, /Очередь на паузе/);
  const timeline = document.getElementById("timeline");
  assert.match(timeline.textContent, /Review.*Prepare.*reviewer <img> · В работе.*checker · В очереди/s);
  assert.equal(timeline.querySelector(".dependencies").textContent, "Связи: из «Prepare», повтор из «Prepare»");
  assert.equal(timeline.querySelector("img"), null);
  const poll = [...timers.values()].find(({ delay }) => delay === 3000);
  assert.ok(poll, "an active widget should schedule a background check");
  poll.callback();
  const background = sent.at(-1);
  assert.equal(background.params.arguments.run_id, run.id);
  assert.equal(refresh.disabled, false);
  refresh.click();
  const manual = sent.at(-1);
  assert.notEqual(manual.id, background.id);
  post({ id: background.id, result: running });
  post({ id: manual.id, result: updated });
  assert.equal(timers.size, 0, "completed runs should stop checking for changes");
  const selectedBeforeCollapse = document.getElementById("run-id").textContent;
  modeButton.click();
  const collapse = sent.at(-1);
  assert.deepEqual(collapse.params, { mode: "inline" });
  post({ id: collapse.id, result: { mode: "inline" } });
  post({ method: "ui/notifications/host-context-changed", params: { availableDisplayModes: ["inline"] } });
  assert.equal(modeButton.hidden, true);
  assert.equal(document.body.dataset.displayMode, "inline");
  assert.equal(document.getElementById("run-id").textContent, selectedBeforeCollapse);
  post({ id: 2, method: "ui/resource-teardown" });
  assert.equal(sent.at(-1).id, 2);
  assert.deepEqual(sent.at(-1).result, {});
  assert.equal(listener, undefined);
});
