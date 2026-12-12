import { test } from "node:test";
import assert from "node:assert/strict";
import { compileWorkflow, formatDiagnostics } from "../dist/compiler.js";
import { workflowFixture } from "./helpers.mjs";

function graph(source) {
  const compiled = compileWorkflow("graph.ts", workflowFixture(source), "run");
  assert.equal(compiled.ok, true, formatDiagnostics(compiled.diagnostics));
  assert.ok(compiled.phaseGraph, "compilation must expose a dependency graph, not just phase names");
  return compiled.phaseGraph;
}

const edges = (g, kind) => g.edges.filter((e) => !kind || e.kind === kind).map((e) => `${e.from}->${e.to}`).sort();

test("awaited phases have a control dependency", () => {
  const g = graph(`phase("Read"); const text = await agent("reader").ask("read"); phase("Write"); await agent("writer").ask(text);`);
  assert.deepEqual(g.nodes.map((n) => n.id), ["Read", "Write"]);
  assert.ok(edges(g).includes("Read->Write"));
});

test("parallel futures fork and join without a false edge between siblings", () => {
  const g = graph(`
const a = future(async () => { phase("A"); return await agent("a").ask("a"); });
const b = future(async () => { phase("B"); return await agent("b").ask("b"); });
const both = await Promise.all([a, b]);
phase("Merge"); await agent("merge").ask(JSON.stringify(both));
`);
  assert.ok(!edges(g).includes("A->B") && !edges(g).includes("B->A"));
  assert.ok(edges(g).includes("A->Merge") && edges(g).includes("B->Merge"));
});

test("a data dependency is retained across a plain alias", () => {
  const g = graph(`phase("Source"); const a = agent("source").ask("a"); const alias = a; phase("Consumer"); await agent("consumer").ask(await alias);`);
  assert.ok(edges(g, "data").includes("Source->Consumer"));
});

test("mutually exclusive branches do not depend on each other", () => {
  const g = graph(`
phase("Decide"); const decision = await agent("decider").ask("yes?");
if (decision === "yes") { phase("Yes"); await agent("yes").ask("yes"); }
else { phase("No"); await agent("no").ask("no"); }
phase("Finish"); await agent("finish").ask("done");
`);
  assert.ok(!edges(g).includes("Yes->No") && !edges(g).includes("No->Yes"));
  assert.ok(edges(g).includes("Decide->Yes") && edges(g).includes("Decide->No"));
  assert.ok(edges(g).includes("Yes->Finish") && edges(g).includes("No->Finish"));
  assert.deepEqual(g.nodes[0].branches, ['if (decision === "yes") → Yes · else → No']);
  assert.equal(g.nodes[1].branches, undefined);
});

test("branch hints identify agents and joins without exposing prompts or comments", () => {
  const g = graph(`
phase("Check");
const ok = args.ready /* private */ && args.enabled;
if (ok /* private */ && args.ready) {
  const result = await agent("reviewer").ask("private");
  report(result);
} else { log("private"); }
await Promise.all([agent("a").ask("private"), agent("b").ask("private")]);
return ok ? agent("yes").ask("private") : agent("no").ask("private");`);
  assert.deepEqual(g.nodes[0].branches, [
    "if (ok && args.ready) → reviewer · else → log",
    "Promise.all",
    "if (ok) → yes · else → no",
  ]);
});

test("switch cases and conditional calls show destinations without inline ask arguments", () => {
  const g = graph(`
phase("Route");
if (await agent("reader").ask<boolean>("private")) report(true);
switch (args.mode) {
  case "fast": phase("Fast"); break;
  default: phase("Full");
}`);
  assert.deepEqual(g.nodes[0].branches, [
    "if (await agent().ask()) → report",
    'switch (args.mode) · "fast" → Fast · default → Full',
  ]);
});

test("a bounded loop records a feedback edge", () => {
  const g = graph(`for (let i = 0; i < 3; i++) { phase("Draft"); await agent().ask("draft"); phase("Review"); await agent().ask("review"); }`);
  assert.ok(edges(g, "loop").includes("Review->Draft"));
});

test("a channel connects producer and consumer, not their source order", () => {
  const g = graph(`
const facts = channel<string>("facts");
const research = future(async () => { phase("Research"); const r = await agent("r").ask("find"); facts.send(r); facts.close(); });
const verify = future(async () => { phase("Verify"); for await (const fact of facts) { await agent().ask(fact); } });
await Promise.all([research, verify]);
`);
  assert.ok(edges(g, "stream").includes("Research->Verify"));
  assert.ok(!edges(g).includes("Verify->Research"));
});

test("hidden container data flow warns rather than fabricating an edge", () => {
  const g = graph(`
const bag: string[] = [];
const producer = future(async () => { phase("Produce"); bag.push(await agent("p").ask("produce")); });
const consumer = future(async () => { phase("Consume"); await agent("c").ask(bag.join(",")); });
await Promise.all([producer, consumer]);
`);
  assert.ok(g.warnings.some((w) => /bag|container|indirect/i.test(w.message)));
});
