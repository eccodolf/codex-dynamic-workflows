import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { request } from "node:http";
import { Engine } from "../dist/engine.js";
import { Store } from "../dist/store.js";
import { callTool } from "../dist/tools.js";
import { makeWorkspace, waitFor } from "./helpers.mjs";

let ws, ctx, run, link;
before(() => {
  ws = makeWorkspace("wf-viewer");
  ctx = { engine: new Engine(ws), store: new Store(ws) };
  run = ctx.engine.createRun({ name: "private-workflow-title", script: 'phase("Prepared"); return 1;' });
});
after(async () => {
  await ctx.viewer?.close();
  fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
async function open() {
  const result = await callTool(ctx, "workflow_view", { run_id: run.id });
  assert.ok(!result.isError, result.text);
  return JSON.parse(result.text).url;
}
function api(route, { id = run.id, token = new URLSearchParams(new URL(link).hash.slice(1)).get("token") } = {}) {
  const url = new URL(route, link);
  url.searchParams.set("run", id);
  if (token !== null) url.searchParams.set("token", token);
  return url;
}

test("workflow_view lazily returns a loopback URL with an unguessable fragment token", async () => {
  link = await open();
  const url = new URL(link);
  assert.equal(url.hostname, "127.0.0.1");
  assert.match(new URLSearchParams(url.hash.slice(1)).get("token"), /^[a-f0-9]{64}$/);
  assert.equal(new URLSearchParams(url.hash.slice(1)).get("run"), run.id);
  const again = await Promise.all([open(), open()]);
  assert.deepEqual(again, [link, link]);
});

test("public assets contain no run data and use a restrictive same-origin policy", async () => {
  const response = await fetch(new URL("/", link));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-security-policy"), /default-src 'none'/);
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const html = await response.text();
  assert.ok(!html.includes(run.meta.name));
  assert.match(html, /lang="ru"/);
  for (const [name, type] of [["/app.js", "javascript"], ["/app.css", "css"], ["/favicon.svg", "svg+xml"]]) {
    const asset = await fetch(new URL(name, link));
    assert.equal(asset.status, 200);
    assert.ok(asset.headers.get("content-type").includes(type));
  }
});

test("snapshot access requires a token and rejects foreign origins, hosts, writes and traversal", async () => {
  assert.equal((await fetch(api("/api/snapshot", { token: null }))).status, 401);
  assert.equal((await fetch(api("/api/snapshot", { token: "wrong" }))).status, 401);
  assert.equal((await fetch(api("/api/snapshot"), { headers: { origin: "https://evil.invalid" } })).status, 403);
  // Node fetch normalizes Host; use http.request so the hostile header actually reaches the server.
  const hostileHost = await new Promise((resolve, reject) => {
    const req = request(api("/api/snapshot"), { headers: { host: "evil.invalid" } }, (res) => {
      res.resume(); res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject); req.end();
  });
  assert.equal(hostileHost, 403);
  assert.equal((await fetch(api("/api/snapshot"), { method: "POST" })).status, 405);
  assert.equal((await fetch(api("/api/snapshot", { id: "../meta" }))).status, 400);
  assert.equal((await fetch(api("/api/snapshot", { id: "wf-unknown" }))).status, 404);
  assert.equal((await fetch(new URL("/missing", link))).status, 404);
  const valid = await fetch(api("/api/snapshot"));
  assert.equal(valid.status, 200);
  assert.equal((await valid.json()).id, run.id);
});

test("agent output API is authenticated, read-only, cursor-paginated and never treats ask ids as paths", async () => {
  link = await open();
  assert.equal((await fetch(api("/api/output", { token: null }))).status, 401);
  assert.equal((await fetch(api("/api/output", { token: "0".repeat(64) }))).status, 401);
  const old = ctx.engine.createRun({ name: "saved-public-output", script: "return 1;" });
  old.journal.append({ k: "ask", key: "saved-answer", agent: "historical", seq: 1, prompt: "task", result: "Saved public answer <script>not executable</script>" });
  old.meta.status = "completed"; old.saveMeta(); old.journal.close(); ctx.engine.runs.delete(old.id);
  const url = api("/api/output", { id: old.id });
  const response = await fetch(url);
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.equal(body.events.length, 1); assert.equal(body.events[0].kind, "result"); assert.equal(body.events[0].historical, true);
  assert.match(body.events[0].text, /Saved public answer/);
  url.searchParams.set("after", String(body.nextCursor));
  assert.equal((await (await fetch(url)).json()).events.length, 0);
  for (const [key, value] of [["after", "-1"], ["after", "NaN"], ["after", "1.5"], ["limit", "0"], ["limit", "501"], ["ask", "../../journal"]]) {
    const bad = api("/api/output", { id: old.id }); bad.searchParams.set(key, value);
    assert.equal((await fetch(bad)).status, 400, key + "=" + value);
  }
  assert.equal((await fetch(api("/api/output"), { method: "POST" })).status, 405);
  assert.equal((await fetch(api("/api/output"), { headers: { origin: "https://evil.invalid" } })).status, 403);
  assert.equal((await fetch(api("/api/output", { id: "wf-missing-run" }))).status, 404);
  const selected = api("/api/output", { id: old.id }); selected.searchParams.set("ask", body.events[0].askId);
  assert.equal((await (await fetch(selected)).json()).events.length, 1);
  selected.searchParams.set("ask", "ask-" + "0".repeat(24));
  assert.equal((await (await fetch(selected)).json()).events.length, 0);
});

test("refresh reads snapshots and public output updated by another engine", async () => {
  const owner = new Engine(ws);
  const shared = owner.createRun({ name: "external-view", script: "return 42;" });
  const snapshot = api("/api/snapshot", { id: shared.id });
  const output = api("/api/output", { id: shared.id });
  assert.equal((await (await fetch(snapshot)).json()).status, "awaiting_confirmation");
  assert.deepEqual((await (await fetch(output)).json()).events, []);

  shared.journal.append({ k: "ask", key: "external-answer", agent: "worker", seq: 1, prompt: "task", result: "external result" });
  await shared.startExecution();
  shared.journal.close();

  const refreshed = await (await fetch(snapshot)).json();
  assert.equal(refreshed.status, "completed");
  assert.equal(refreshed.result, 42);
  assert.equal((await (await fetch(output)).json()).events[0].text, "external result");
});

test("SSE carries live projections and detaches listeners when the browser disconnects", async () => {
  const chartRun = ctx.engine.createRun({ name: "streaming-view", script: `
await artifact.chart("perf", { x: { field: "round" }, y: { field: "ms" } });
report({ round: 1, ms: 9 }, "perf");
await hole<void>("second point", "continue");
report({ round: 2, ms: 4 }, "perf");
await hole<void>("finish", "hold the live view");
return 1;
` });
  await chartRun.startExecution();
  const controller = new AbortController();
  const baseline = chartRun.events.listenerCount("change");
  const response = await fetch(api("/events", { id: chartRun.id }), { signal: controller.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const reader = response.body.getReader();
  let buffered = "";
  async function nextSnapshot() {
    for (;;) {
      const split = buffered.indexOf("\n\n");
      if (split >= 0) {
        const frame = buffered.slice(0, split); buffered = buffered.slice(split + 2);
        const data = frame.split("\n").find((l) => l.startsWith("data: "));
        if (data) return JSON.parse(data.slice(6));
      } else {
        const part = await reader.read();
        assert.ok(!part.done, "stream must stay open while the workflow is waiting");
        buffered += new TextDecoder().decode(part.value);
      }
    }
  }
  try {
    const initial = await nextSnapshot();
    assert.equal(initial.dashboards[0].points.length, 1);
    chartRun.fillHole("second point", "return;");
    let updated;
    do { updated = await nextSnapshot(); } while (updated.dashboards[0].points.length < 2);
    assert.deepEqual(updated.dashboards[0].points, [{ label: "1", value: 9 }, { label: "2", value: 4 }]);
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
  await waitFor(() => chartRun.events.listenerCount("change") === baseline);
  await waitFor(() => chartRun.meta.status === "waiting_holes");
  chartRun.fillHole("finish", "return;");
  await waitFor(() => chartRun.meta.status === "completed");
});
