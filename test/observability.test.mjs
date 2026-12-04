import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { setupStub, makeWorkspace, stubLogPath, waitFor } from "./helpers.mjs";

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
  const run = engine.createRun({ name: "observe", script });
  await run.startExecution();
  assert.equal(run.meta.status, "completed", JSON.stringify(run.snapshot().error));
  return run;
}

test("a prepared run exposes planned graph nodes before executing", () => {
  const run = engine.createRun({ name: "prepared", script: `phase("Read"); const s = await agent("r").ask("read"); phase("Write"); await agent("w").ask(s);` });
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

test("a phase with an outstanding ask is active while its sibling settles", async () => {
  const run = engine.createRun({ name: "in-flight", script: `phase("Work"); await agent("worker").ask("SLOW work"); return 1;` });
  const completion = run.startExecution();
  await waitFor(() => run.isLive());
  const g = run.snapshot().phaseGraph;
  assert.ok(g, "live snapshot must include the graph");
  assert.equal(g.nodes.find((n) => n.id === "Work").state, "active");
  await completion;
});
