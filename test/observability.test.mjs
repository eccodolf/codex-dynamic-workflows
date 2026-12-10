import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { setupStub, makeWorkspace, stubLogPath, waitFor, workflowFixture } from "./helpers.mjs";

let ws, engine;
before(() => {
  ws = makeWorkspace("wf-observe");
  setupStub(path.join(ws, ".stub"));
  process.env.WF_STUB_LOG = stubLogPath(ws);
  engine = new Engine(ws);
});
after(() => {
  delete process.env.WF_STUB_LOG;
  try { fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
});
async function execute(script) {
  const run = engine.createRun({ name: "observe", script: workflowFixture(script) });
  await run.startExecution();
  assert.equal(run.meta.status, "completed", JSON.stringify(run.snapshot().error));
  return run;
}

test("a prepared run exposes planned graph nodes before executing", () => {
  const run = engine.createRun({ name: "prepared", script: workflowFixture(`phase("Read"); const s = await agent("r").ask("read"); phase("Write"); await agent("w").ask(s);`) });
  const g = run.snapshot().phaseGraph;
  assert.ok(g, "snapshot must include the planned graph");
  assert.deepEqual(g.nodes.map((n) => [n.id, n.state]), [["Read", "pending"], ["Write", "pending"]]);
});

test("interleaved futures keep asks in their lexical phase", async () => {
  const run = await execute(`
const a = future(async () => { phase("A"); await agent("a1").ask("SLOW a"); await agent("a2").ask("a again"); });
const b = future(async () => { phase("B"); await agent("b").ask("b"); });
await Promise.all([a, b]);
return "done";
`);
  const stages = Object.fromEntries(run.snapshot().phasesTimeline.map((p) => [p.name, p.asks]));
  assert.deepEqual(stages, { A: 2, B: 1 });
  assert.ok(run.snapshot().phaseGraph.nodes.every((n) => n.state === "settled"));
  const restored = new Engine(ws).getRun(run.id).snapshot();
  assert.deepEqual(restored.phasesTimeline.map((p) => [p.name, p.asks]), [["A", 2], ["B", 1]]);
});

test("a live chart projects reports by tag and survives a hole replay without duplicates", async () => {
  const run = engine.createRun({ name: "live-chart", script: workflowFixture(`
await artifact.chart("perf", { title: "Latency", x: { field: "round" }, y: { field: "ms" } });
report({ round: 1, ms: 20 }, "perf");
await hole<void>("continue", "next point");
report({ round: 2, ms: 10 }, "perf");
return "done";
`) });
  await run.startExecution();
  assert.equal(run.meta.status, "waiting_holes", JSON.stringify(run.snapshot().error));
  assert.deepEqual(run.snapshot().dashboards[0].points, [{ label: "1", value: 20 }]);
  const filled = run.fillHole("continue", "return;");
  assert.equal(filled.ok, true);
  await waitFor(() => run.meta.status === "completed");
  const chart = run.snapshot().dashboards[0];
  assert.deepEqual(chart.points, [{ label: "1", value: 20 }, { label: "2", value: 10 }]);
  assert.equal(run.journal.all().filter((e) => e.k === "report").length, 2);
  assert.equal(run.journal.all().filter((e) => e.k === "chart").length, 1);
  assert.deepEqual(new Engine(ws).getRun(run.id).snapshot().dashboards[0].points, chart.points);
});

test("reports before chart registration are projected and unrelated tags stay out", async () => {
  const run = await execute(`
report({ round: 1, value: 99 }, "other");
report({ round: 2, value: 12 }, "series");
await artifact.chart("series", { x: { field: "round" }, y: { field: "value" } });
report({ round: 3, value: "invalid" }, "series");
return 1;
`);
  const chart = run.snapshot().dashboards[0];
  assert.deepEqual(chart.points, [{ label: "2", value: 12 }]);
  assert.equal(chart.invalidItems, 1);
  const artifact = run.snapshot().artifacts.find((a) => a.id === "series");
  assert.match(fs.readFileSync(artifact.path, "utf8"), /\| 2 \| 12 \|/);
});

test("static chart points remain static when tagged reports arrive", async () => {
  const run = await execute(`
await artifact.chart("static", { points: [{ label: "baseline", value: 9 }] });
report({ label: "not a point", value: 0 }, "static");
return 1;
`);
  assert.deepEqual(run.snapshot().dashboards[0].points, [{ label: "baseline", value: 9 }]);
});

test("a run records the actual Codex launcher and version before agent answers, once per run", async () => {
  const run = engine.createRun({ name: "runtime-info", script: `phase("Agents"); await Promise.all([agent("one").ask("one"),agent("two").ask("two")]); return 1;` });
  let recordedBeforeAnswer = false;
  run.events.on("change", () => {
    if (run.meta.codexRuntime && !run.journal.all().some((e) => e.k === "ask")) recordedBeforeAnswer = true;
  });
  await run.startExecution();
  assert.equal(run.meta.status, "completed", JSON.stringify(run.snapshot().error));
  assert.equal(recordedBeforeAnswer, true);
  assert.equal(run.snapshot().codexRuntime.version, "0.173.0");
  assert.equal(run.journal.all().filter((e) => e.k === "runtime").length, 1);
});

test("a phase with an outstanding ask is active while its sibling settles", async () => {
  const run = engine.createRun({ name: "in-flight", script: workflowFixture(`phase("Work"); await agent("worker").ask("SLOW work"); return 1;`) });
  const completion = run.startExecution();
  await waitFor(() => run.isLive());
  const g = run.snapshot().phaseGraph;
  assert.ok(g, "live snapshot must include the graph");
  assert.equal(g.nodes.find((n) => n.id === "Work").state, "active");
  await completion;
});
