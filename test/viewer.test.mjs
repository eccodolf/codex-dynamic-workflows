import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { request } from "node:http";
import { Engine } from "../dist/engine.js";
import { Store } from "../dist/store.js";
import { callTool } from "../dist/tools.js";
import { makeWorkspace, waitFor, workflowFixture } from "./helpers.mjs";

let ws, ctx, run, link;
before(() => {
  ws = makeWorkspace("wf-viewer");
  ctx = { engine: new Engine(ws), store: new Store(ws) };
  run = ctx.engine.createRun({ name: "private-workflow-title", script: workflowFixture('phase("Prepared"); return 1;') });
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

async function openSnapshots(t, id) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
  const response = await fetch(api("/events", { id }), { signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let buffered = "";
  return {
    async next(matches = () => true) {
      for (;;) {
        const split = buffered.indexOf("\n\n");
        if (split >= 0) {
          const frame = buffered.slice(0, split);
          buffered = buffered.slice(split + 2);
          const data = frame.split("\n").find((line) => line.startsWith("data: "));
          if (data) {
            const snapshot = JSON.parse(data.slice(6));
            if (matches(snapshot)) return snapshot;
          }
        } else {
          const part = await reader.read();
          assert.ok(!part.done, "stream must stay open while waiting for the snapshot");
          buffered += decoder.decode(part.value, { stream: true });
        }
      }
    },
    async close() {
      controller.abort();
      await reader.cancel().catch(() => undefined);
    },
  };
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
  assert.match(response.headers.get("content-security-policy"), /(?:^|; )frame-src 'self'(?:;|$)/);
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
  const old = ctx.engine.createRun({ name: "saved-public-output", script: workflowFixture("return 1;") });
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

test("open SSE and refresh read snapshots updated by another engine", async (t) => {
  const owner = new Engine(ws);
  const shared = owner.createRun({ name: "external-view", script: workflowFixture("return 42;") });
  const snapshot = api("/api/snapshot", { id: shared.id });
  const output = api("/api/output", { id: shared.id });
  assert.equal((await (await fetch(snapshot)).json()).status, "awaiting_confirmation");
  assert.deepEqual((await (await fetch(output)).json()).events, []);
  const stream = await openSnapshots(t, shared.id);
  assert.equal((await stream.next()).status, "awaiting_confirmation");

  shared.journal.append({ k: "ask", key: "external-answer", agent: "worker", seq: 1, prompt: "task", result: "external result" });
  await shared.startExecution();
  shared.journal.close();

  const refreshed = await (await fetch(snapshot)).json();
  assert.equal(refreshed.status, "completed");
  assert.equal(refreshed.result, 42);
  assert.equal((await (await fetch(output)).json()).events[0].text, "external result");
  assert.deepEqual(await stream.next((value) => value.status === "completed"), refreshed);
});

test("SSE follows a recovered run started after the stream opens", async (t) => {
  const previous = new Engine(ws).createRun({
    name: "recovered-view",
    script: workflowFixture(`await hole<void>("continue", "Продолжить"); return "Восстановлено";`),
  });
  previous.journal.close();
  const prepared = ctx.engine.getRun(previous.id);
  const stream = await openSnapshots(t, previous.id);
  assert.equal((await stream.next()).status, "awaiting_confirmation");

  const recovered = ctx.engine.getRun(previous.id);
  assert.notEqual(recovered, prepared);
  await recovered.startExecution();
  const waiting = await stream.next((value) => value.status === "waiting_holes");
  assert.equal(waiting.holes[0].prompt, "Продолжить");
  assert.equal(recovered.events.listenerCount("change"), 1);
  recovered.fillHole("continue", "return;");
  const complete = await stream.next((value) => value.status === "completed");
  assert.equal(complete.result, "Восстановлено");
  await stream.close();
  await waitFor(() => recovered.events.listenerCount("change") === 0);
});

test("SSE carries live projections and detaches listeners when the browser disconnects", async (t) => {
  const chartRun = ctx.engine.createRun({ name: "streaming-view", script: workflowFixture(`
await artifact.chart("perf", { x: { field: "round" }, y: { field: "ms" } });
report({ round: 1, ms: 9 }, "perf");
await hole<void>("second point", "continue");
report({ round: 2, ms: 4 }, "perf");
await hole<void>("finish", "hold the live view");
return 1;
`) });
  await chartRun.startExecution();
  const baseline = chartRun.events.listenerCount("change");
  const stream = await openSnapshots(t, chartRun.id);
  const initial = await stream.next();
  assert.equal(initial.dashboards[0].points.length, 1);
  chartRun.fillHole("second point", "return;");
  const updated = await stream.next((value) => value.dashboards[0].points.length >= 2);
  assert.deepEqual(updated.dashboards[0].points, [{ label: "1", value: 9 }, { label: "2", value: 4 }]);
  await stream.close();
  await waitFor(() => chartRun.events.listenerCount("change") === baseline);
  await waitFor(() => chartRun.meta.status === "waiting_holes");
  chartRun.fillHole("finish", "return;");
  await waitFor(() => chartRun.meta.status === "completed");
});

test("published artifact versions can be previewed as text and downloaded over authenticated GET", async () => {
  const project = path.join(ws, "artifact-project");
  fs.mkdirSync(project);
  const html = "<h1>Published report</h1>";
  fs.writeFileSync(path.join(project, "report.html"), html);
  fs.writeFileSync(path.join(project, "unpublished.txt"), "not published");
  const artifactRun = ctx.engine.createRun({
    name: "artifact-view", workspace: project,
    script: workflowFixture(`await artifact.markdown("notes", "# Draft");
await artifact.markdown("notes", "# Final");
await artifact.file("web-report", "report.html");`),
  });
  await artifactRun.startExecution();
  assert.equal(artifactRun.meta.status, "completed", JSON.stringify(artifactRun.snapshot().error));
  const snapshot = await (await fetch(api("/api/snapshot", { id: artifactRun.id, token: new URLSearchParams(new URL(await ctx.viewer.open(artifactRun.id)).hash.slice(1)).get("token") }))).json();
  assert.ok(Array.isArray(snapshot.artifactVersions), "snapshot should expose prior publications");
  assert.deepEqual(snapshot.artifactVersions.filter((entry) => entry.id === "notes").map((entry) => entry.version), [1, 2]);

  const artifactToken = new URLSearchParams(new URL(await ctx.viewer.open(artifactRun.id)).hash.slice(1)).get("token");
  const artifact = (id, version, mode, token = artifactToken) => {
    const url = api("/api/artifact", { id: artifactRun.id, token });
    url.searchParams.set("id", id);
    if (version) url.searchParams.set("version", String(version));
    if (mode) url.searchParams.set("mode", mode);
    return url;
  };
  assert.equal((await fetch(artifact("notes", 1, "preview", null))).status, 401);
  assert.equal((await fetch(artifact("notes", 1, "preview"), { method: "POST" })).status, 405);
  const preview = await fetch(artifact("notes", 1, "preview"));
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get("content-type"), /^text\/plain/);
  assert.match(preview.headers.get("content-security-policy"), /sandbox/);
  assert.equal(await preview.text(), "# Draft");
  const latest = await fetch(artifact("notes"));
  assert.equal(await latest.text(), "# Final");
  const htmlPreview = await fetch(artifact("web-report"));
  assert.match(htmlPreview.headers.get("content-type"), /^text\/plain/);
  assert.equal(await htmlPreview.text(), html);
  const render = (id = "web-report", version = 1, token = artifactToken) => {
    const url = artifact(id, version, null, token);
    url.pathname = "/api/artifact/html";
    return url;
  };
  const iframe = { headers: { "Sec-Fetch-Dest": "iframe" } };
  const rendered = await fetch(render(), iframe);
  assert.equal(rendered.status, 200);
  assert.match(rendered.headers.get("content-type"), /^text\/html; charset=utf-8$/);
  const policy = rendered.headers.get("content-security-policy").split("; ").sort();
  assert.deepEqual(policy, ["base-uri 'none'", "default-src 'none'", "form-action 'none'", "frame-ancestors 'self'", "sandbox", "style-src 'unsafe-inline'"]);
  assert.equal(rendered.headers.get("referrer-policy"), "no-referrer");
  assert.equal(rendered.headers.get("set-cookie"), null);
  assert.equal(await rendered.text(), html);
  assert.equal((await fetch(render())).status, 403);
  assert.equal((await fetch(render("web-report", 1, null), iframe)).status, 401);
  assert.equal((await fetch(render("notes"), iframe)).status, 415);
  assert.equal((await fetch(render("web-report", 99), iframe)).status, 404);
  assert.equal((await fetch(render("unpublished.txt"), iframe)).status, 404);
  const wrongRenderRun = render();
  wrongRenderRun.searchParams.set("run", run.id);
  assert.equal((await fetch(wrongRenderRun, iframe)).status, 404);
  const download = await fetch(artifact("web-report", 1, "download"));
  assert.match(download.headers.get("content-type"), /^application\/octet-stream/);
  assert.match(download.headers.get("content-disposition"), /^attachment;.*report\.html/);
  assert.equal(await download.text(), html);
  assert.equal((await fetch(artifact("notes", 99))).status, 404);
  assert.equal((await fetch(artifact("unpublished.txt"))).status, 404);
  const wrongRun = artifact("notes");
  wrongRun.searchParams.set("run", run.id);
  assert.equal((await fetch(wrongRun)).status, 404);
});

test("artifact delivery keeps real paths inside the recorded project and artifact storage", async () => {
  const project = path.join(ws, "bounded-project"), outside = path.join(ws, "outside-artifacts");
  fs.mkdirSync(project);fs.mkdirSync(outside);
  fs.writeFileSync(path.join(project, "inside.txt"), "published inside");
  fs.writeFileSync(path.join(outside, "other.txt"), "outside the project");
  fs.symlinkSync(outside, path.join(project, "linked"), "junction");
  const artifactRun = ctx.engine.createRun({
    name: "bounded-artifacts", workspace: project, script: workflowFixture('return;'),
  });
  const dir = path.join(artifactRun.dir, "artifacts");
  fs.symlinkSync(outside, dir, "junction");
  artifactRun.journal.append({ k: "artifact", id: "inside", kind: "file", path: "inside.txt", version: 1 });
  artifactRun.journal.append({ k: "artifact", id: "linked", kind: "file", path: "linked/other.txt", version: 1 });
  artifactRun.journal.append({ k: "artifact", id: "storage-link", kind: "markdown", path: path.join(dir, "other.txt"), version: 1 });
  artifactRun.journal.append({ k: "artifact", id: "outside", kind: "file", path: path.join(outside, "other.txt"), version: 1 });
  const token = new URLSearchParams(new URL(await ctx.viewer.open(artifactRun.id)).hash.slice(1)).get("token");
  const retrieve = (id) => {
    const url = api("/api/artifact", { id: artifactRun.id, token });
    url.searchParams.set("id", id);
    return fetch(url);
  };
  assert.equal(await (await retrieve("inside")).text(), "published inside");
  for (const id of ["linked", "storage-link", "outside"]) assert.equal((await retrieve(id)).status, 404, id);
});

test("a third Markdown publication preserves the first two recorded versions", async () => {
  const artifactRun = ctx.engine.createRun({
    name: "third-version",
    script: workflowFixture(`await artifact.markdown("notes", "first");
await artifact.markdown("notes", "second");
await artifact.markdown("notes", "third");`),
  });
  await artifactRun.startExecution();
  const published = artifactRun.journal.all().filter((entry) => entry.k === "artifact");
  assert.deepEqual(published.map((entry) => entry.version), [1, 2, 3]);
  assert.deepEqual(published.map((entry) => fs.readFileSync(entry.path, "utf8")), ["first", "second", "third"]);
});

test("run exports preserve full results and published versions, with public output explicit", async () => {
  const script = Array.from({ length: 25 }, (_, index) => "report({ index: " + index + " });").join("\n");
  const exportedRun = ctx.engine.createRun({
    name: "exportable-run",
    script: workflowFixture(script + `await artifact.markdown("notes", "# Draft");
await artifact.markdown("notes", "# Final", { primary: true });
return { conclusion: "a".repeat(21_000) + "FULL-TAIL" };`),
  });
  exportedRun.journal.append({ k: "ask", key: "history-answer", agent: "review", seq: 1, prompt: "internal prompt", result: "public output marker" });
  await exportedRun.startExecution();
  assert.equal(exportedRun.meta.status, "completed", JSON.stringify(exportedRun.snapshot().error));
  exportedRun.journal.close();
  ctx.engine.runs.delete(exportedRun.id);

  const download = (format, includeOutput = false, token) => {
    const url = api("/api/export", { id: exportedRun.id, token });
    url.searchParams.set("format", format);
    if (includeOutput) url.searchParams.set("include_output", "true");
    return fetch(url);
  };
  assert.equal((await download("json", false, null)).status, 401);
  const response = await download("json");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-disposition"), /^attachment;.*\.json/);
  const values = await response.text(), doc = JSON.parse(values);
  assert.equal(doc.run.id, exportedRun.id);
  assert.equal(doc.run.status, "completed");
  assert.equal(doc.result.conclusion, "a".repeat(21_000) + "FULL-TAIL");
  assert.equal(doc.reports.length, 25);
  assert.deepEqual(doc.reports[0].item, { index: 0 });
  assert.deepEqual(doc.artifacts.map((item) => [item.id, item.version, item.path]), [
    ["notes", 1, "artifacts/notes.md"], ["notes", 2, "artifacts/notes.v2.md"],
  ]);
  assert.doesNotMatch(values, /public output marker|internal prompt/);
  assert.equal(values.includes(new URL(link).hash.slice(-64)), false);
  assert.equal(values.includes(JSON.stringify(ws).slice(1, -1)), false);
  assert.equal(doc.publicOutput, undefined);

  const withOutput = await (await download("json", true)).json();
  assert.equal(withOutput.publicOutput.events[0].text, "public output marker");
  assert.doesNotMatch(JSON.stringify(withOutput), /internal prompt/);
  const markdown = await download("markdown");
  assert.equal(markdown.status, 200);
  assert.match(markdown.headers.get("content-disposition"), /^attachment;.*\.md/);
  assert.match(markdown.headers.get("content-type"), /^text\/markdown/);
  const body = await markdown.text();
  assert.match(body, /FULL-TAIL/);
  assert.match(body, /artifacts\/notes\.v2\.md/);
  assert.doesNotMatch(body, /public output marker|internal prompt/);
});

test("viewer history, cursors and lineage stay in the project authorized by the viewer link", async () => {
  const foreignWorkspace = path.join(ws, "foreign-project");
  fs.mkdirSync(foreignWorkspace);
  const former = ctx.engine.createRun({ name: "lineage-review before", script: workflowFixture("return 1;") });
  const current = ctx.engine.createRun({ name: "lineage-review after", script: workflowFixture("return 2;") });
  const foreign = ctx.engine.createRun({ name: "lineage-review unrelated", script: workflowFixture("return 3;"), workspace: foreignWorkspace });
  former.meta.supersededBy = current.id;
  former.saveMeta();
  current.meta.supersedes = former.id;
  current.meta.supersededBy = foreign.id;
  current.saveMeta();

  const history = api("/api/history", { id: current.id });
  history.searchParams.set("name", "lineage-review");
  history.searchParams.set("limit", "1");
  assert.equal((await fetch(history, { headers: { origin: "https://foreign.invalid" } })).status, 403);
  const invalid = new URL(history);invalid.searchParams.set("token", "0".repeat(64));
  assert.equal((await fetch(invalid)).status, 401);
  const first = await fetch(history);
  assert.equal(first.status, 200);
  const page = await first.json();
  assert.equal(page.runs.length, 1);
  assert.ok(page.nextCursor);
  history.searchParams.set("after", page.nextCursor);
  const next = await (await fetch(history)).json();
  assert.deepEqual(new Set([...page.runs, ...next.runs].map((item) => item.id)), new Set([former.id, current.id]));
  history.searchParams.set("after", foreign.id);
  assert.equal((await fetch(history)).status, 400);
  history.searchParams.delete("after");
  history.searchParams.set("project", foreignWorkspace);
  const forcedProject = await (await fetch(history)).json();
  assert.ok(forcedProject.runs.every((item) => item.workspace === ws));
  assert.equal((await fetch(api("/api/snapshot", { id: foreign.id }))).status, 404);
  assert.equal((await fetch(api("/api/history", { id: foreign.id }))).status, 404);

  const snapshot = await (await fetch(api("/api/snapshot", { id: current.id }))).json();
  assert.equal(snapshot.lineage.predecessor.id, former.id);
  assert.equal(snapshot.lineage.successor, undefined);
  const prior = await (await fetch(api("/api/snapshot", { id: former.id }))).json();
  assert.equal(prior.lineage.successor.id, current.id);
  const otherLink = new URL(await ctx.viewer.open(foreign.id));
  const otherToken = new URLSearchParams(otherLink.hash.slice(1)).get("token");
  assert.notEqual(otherToken, history.searchParams.get("token"));
  assert.equal((await fetch(api("/api/snapshot", { id: foreign.id, token: otherToken }))).status, 200);
});

test("an open SSE stream cannot follow a run moved to another project", async (t) => {
  const local = ctx.engine.createRun({ name: "before relocation", script: workflowFixture("return 1;") });
  const foreignWorkspace = path.join(ws, "relocated-project");
  fs.mkdirSync(foreignWorkspace);
  const stream = await openSnapshots(t, local.id);
  assert.equal((await stream.next()).workspace, ws);
  local.meta.workspace = foreignWorkspace;
  local.meta.name = "after relocation";
  local.saveMeta();
  await assert.rejects(stream.next(), /stream must stay open while waiting for the snapshot/);
});

test("the saved catalog lists both scopes and pins details without exposing filesystem paths", async (t) => {
  const priorHome = process.env.CODEX_WF_HOME;
  process.env.CODEX_WF_HOME = path.join(ws, "catalog-global");
  t.after(() => {
    if (priorHome === undefined) delete process.env.CODEX_WF_HOME;
    else process.env.CODEX_WF_HOME = priorHome;
  });
  const store = new Store(ws);
  const base = { name: "same-catalog-name", description: "Test saved definitions", script: workflowFixture("return 1;") };
  const global = store.save({ ...base, scope: "global" });
  const local = store.save({
    ...base, scope: "project", script: workflowFixture("return args.limit;"),
    args: { limit: { type: "number", description: "Limit", default: 4 } },
  });
  const foreignWorkspace = path.join(ws, "saved-foreign-project");
  fs.mkdirSync(foreignWorkspace);
  const foreignStore = new Store(foreignWorkspace);
  const foreign = foreignStore.save({ ...base, name: "elsewhere-catalog", scope: "project" });
  const catalog = api("/api/saved");
  assert.equal((await fetch(api("/api/saved", { token: null }))).status, 401);
  assert.equal((await fetch(catalog, { method: "POST" })).status, 405);
  const listed = await fetch(catalog);
  assert.equal(listed.status, 200);
  const listing = await listed.json();
  assert.deepEqual(new Set(listing.workflows.map((item) => item.id)), new Set([global.id, local.id]));
  assert.ok(listing.workflows.every((item) => !Object.hasOwn(item, "file") && !Object.hasOwn(item, "script")));
  const detail = (item, revision = item.revision) => {
    const url = new URL(catalog);
    for (const [k,v] of Object.entries({ name: item.name, scope: item.scope, id: item.id, revision })) url.searchParams.set(k, String(v));
    return fetch(url);
  };
  const selected = await (await detail(local)).json();
  assert.equal(selected.workflow.script, workflowFixture("return args.limit;"));
  assert.equal(selected.workflow.args.limit.default, 4);
  assert.equal(Object.hasOwn(selected.workflow, "file"), false);
  assert.equal((await detail(local, 99)).status, 404);
  assert.equal((await detail(foreign)).status, 404);
  assert.equal((await detail({ ...local, name: "../elsewhere-catalog" })).status, 404);

  const linkedWorkspace = path.join(ws, "saved-catalog-link");
  fs.mkdirSync(path.join(linkedWorkspace, ".codex-workflow"), { recursive: true });
  fs.symlinkSync(foreignStore.projectSavedDir(), new Store(linkedWorkspace).projectSavedDir(), "junction");
  const linked = ctx.engine.createRun({ workspace: linkedWorkspace, name: "linked catalog", script: workflowFixture("return 1;") });
  const linkToken = new URLSearchParams(new URL(await ctx.viewer.open(linked.id)).hash.slice(1)).get("token");
  const bounded = api("/api/saved", { id: linked.id, token: linkToken });
  const result = await (await fetch(bounded)).json();
  assert.deepEqual(result.workflows.map((item) => item.id), [global.id]);
  for (const [k,v] of Object.entries({ name: foreign.name, scope: "project", id: foreign.id, revision: foreign.revision })) bounded.searchParams.set(k, String(v));
  assert.equal((await fetch(bounded)).status, 404);
});

test("phase instances preserve journal order and identify visits from earlier attempts", () => {
  const phaseRun = ctx.engine.createRun({ name: "phase history", script: workflowFixture('phase("Work"); return 1;') });
  phaseRun.journal.append({ k: "status", status: "running" });
  phaseRun.journal.append({ k: "phase", name: "Work", seq: 0 });
  phaseRun.journal.append({ k: "status", status: "stopped" });
  phaseRun.journal.append({ k: "status", status: "running" });
  phaseRun.journal.append({ k: "phase", name: "Work", seq: 0 });
  phaseRun.journal.append({ k: "phase", name: "Next", seq: 1 });
  const expected = [
    { id: "phase-1", name: "Work", seq: 0, historical: true },
    { id: "phase-4", name: "Work", seq: 0, historical: false },
    { id: "phase-5", name: "Next", seq: 1, historical: false },
  ];
  assert.deepEqual(phaseRun.snapshot().phaseInstances, expected);
  phaseRun.journal.close();
  const legacy = new Engine(path.join(ws, "elsewhere"), { legacyRunDirs: [ctx.engine.runsDir()] }).getRun(phaseRun.id);
  assert.equal(legacy.readOnly, true);
  assert.deepEqual(legacy.snapshot().phaseInstances, expected);
});
