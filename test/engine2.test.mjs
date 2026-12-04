import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { setupStub, makeWorkspace, stubLogPath, readStubCalls, waitFor } from "./helpers.mjs";

let ws;
let engine;

before(() => {
  ws = makeWorkspace("wf-engine2");
  setupStub(path.join(ws, ".stub"));
  process.env.WF_STUB_LOG = stubLogPath(ws);
  engine = new Engine(ws);
});

after(() => {
  delete process.env.WF_STUB_LOG;
  try {
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {}
});

const runScript = async (script, opts = {}) => {
  const run = engine.createRun({ name: opts.name ?? "t2", script, ...opts });
  await run.startExecution();
  await waitFor(
    () => ["completed", "errored", "waiting_holes", "stopped"].includes(run.meta.status) && !run.isLive(),
  );
  return run;
};

test("a raw rejected promise nobody awaits fails the live run as UnhandledRejection", async () => {
  const run = engine.createRun({
    name: "raw-rejection",
    script: `
await agent("busy").ask("SLOW keep the run alive");
return "never";
`,
  });
  void run.startExecution();
  // fire the same attribution the process-level handler would make for a raw vm rejection
  const { __testUnhandledRejection } = await import("../dist/engine.js");
  await waitFor(() => run.isLive());
  __testUnhandledRejection(new Error("raw rejection from the script"));
  await waitFor(() => ["errored", "completed"].includes(run.meta.status));
  assert.equal(run.meta.status, "errored");
  assert.equal(run.snapshot().error.name, "UnhandledRejection");
  assert.match(run.snapshot().error.message, /raw rejection/);
});

test("a script throw fails the run with the error serialized", async () => {
  const run = await runScript(`
const x: string[] = [];
throw new Error("script blew up");
`);
  assert.equal(run.meta.status, "errored");
  assert.equal(run.snapshot().error.name, "Error");
  assert.match(run.snapshot().error.message, /script blew up/);
});

test("a channel left open with no consumer fails at settlement", async () => {
  const run = await runScript(`
const ch = channel<number>("fire-and-forget");
ch.send(1);
return "sent into the void";
`);
  assert.equal(run.meta.status, "errored");
  assert.equal(run.snapshot().error.name, "ChannelDeadlock");
  assert.match(run.snapshot().error.message, /never closed/);
});

test("stopping a run parked on a question ends it stopped, and resume replays", async () => {
  const run = engine.createRun({
    name: "stop-q",
    script: `
const a = await agent("q1").ask("ESCALATE stop me");
return a;
`,
  });
  void run.startExecution();
  await waitFor(() => run.questionsPending.size === 1);
  run.stop("user");
  await waitFor(() => run.meta.status === "stopped");
  // resume: the escalated ask was never settled, so it dispatches again and re-parks
  run.resume();
  await waitFor(() => run.questionsPending.size === 1 || run.meta.status === "completed");
  assert.equal(run.questionsPending.size, 1);
});

test("stopping a run with a parked channel consumer wakes it and ends stopped", async () => {
  const run = engine.createRun({
    name: "stop-ch",
    script: `
const ch = channel<number>("parked");
const c = future(async () => {
  for await (const v of ch) { void v; }
});
await agent("blocker").ask("SLOW hold the run open");
ch.close();
await c;
return "done";
`,
  });
  void run.startExecution();
  await waitFor(() => run.meta.status === "running");
  await new Promise((r) => setTimeout(r, 150)); // let the consumer park on the channel
  run.stop("user");
  await waitFor(() => run.meta.status === "stopped");
  assert.equal(run.meta.status, "stopped");
});

test("a hole with a body runs the body instead of parking", async () => {
  const run = await runScript(`
return await hole<string>("already decided", "…", async () => "decided inline");
`);
  assert.equal(run.meta.status, "completed");
  assert.equal(run.snapshot().result, "decided inline");
  assert.equal(run.holesPending.size, 0);
});

test("fillHole with an unknown name reports it without splicing", async () => {
  const run = await runScript(`
return await hole<string>("real hole", "…");
`);
  assert.equal(run.meta.status, "waiting_holes");
  const bad = run.fillHole("no such hole", `return 1;`);
  assert.equal(bad.ok, false);
  assert.match(bad.diagnostics, /no unfilled hole/);
  assert.equal(run.meta.status, "waiting_holes");
  run.fillHole("real hole", `return "filled";`);
  await waitFor(() => run.meta.status === "completed");
});

test("fillHole on a run without holes throws", async () => {
  const run = await runScript(`return 1;`);
  assert.throws(() => run.fillHole("anything", `return 1;`), /no holes to fill/);
});

test("an empty ask prompt is rejected", async () => {
  const run = await runScript(`
await agent("empty").ask("");
return "never";
`);
  assert.equal(run.meta.status, "errored");
  assert.match(JSON.stringify(run.snapshot().error), /non-empty prompt/);
});

test("world.run failures are journaled and replayed as the same failure", async () => {
  const script = `
let failed = false;
try {
  await world.run("definitely-not-a-command-xyz", ["--boom"]);
} catch {
  failed = true;
}
return { failed };
`;
  const run = await runScript(script, { name: "failing-gate" });
  assert.equal(run.meta.status, "completed");
  assert.equal(JSON.parse(JSON.stringify(run.snapshot().result)).failed, true);
  // the failure itself is journaled with its error code, so a replay reproduces it
  const gateEntries = run.journal.all().filter((e) => e.k === "run");
  assert.equal(gateEntries.length, 1);
  assert.equal(gateEntries[0].result.__error.code, "SpawnError");
  // the amended run replays the journaled failure instead of spawning anything
  const revised = engine.amendRun(run, { script: script + `\n` });
  await waitFor(() => revised.meta.status === "completed");
  assert.equal(revised.journal.all().filter((e) => e.k === "run").length, 0);
  assert.equal(JSON.parse(JSON.stringify(revised.snapshot().result)).failed, true);
});

test("files.read of a missing file rejects catchably inside the script", async () => {
  const run = await runScript(`
let caught = false;
try {
  await files.read("no/such/file.ts");
} catch {
  caught = true;
}
return caught;
`, { name: "read-miss" });
  assert.equal(run.meta.status, "completed");
  assert.equal(run.snapshot().result, true);
});

test("engine skips unreadable run directories when listing", async () => {
  const junk = path.join(engine.runsDir(), "wf-corrupt");
  fs.mkdirSync(junk, { recursive: true });
  fs.writeFileSync(path.join(junk, "meta.json"), "{ torn", "utf8");
  const runs = engine.listRuns();
  assert.ok(runs.every((r) => r.id !== "wf-corrupt"));
});

test("a run at a hole stays loadable across engine restarts and fills from the new engine", async () => {
  const run = await runScript(`
const info = await agent("persist").ask("gather info");
return await hole<string>("the tail", "…");
`);
  assert.equal(run.meta.status, "waiting_holes");
  const engine2 = new Engine(ws);
  const loaded = engine2.getRun(run.id);
  const res = loaded.fillHole("the tail", `return "tail:" + info.slice(0, 2);`);
  assert.deepEqual(res, { ok: true, restarted: true });
  await waitFor(() => loaded.meta.status === "completed");
  assert.match(loaded.snapshot().result, /^tail:/);
});

test("sandbox escape attempts stay inside the realm", async () => {
  const run = await runScript(`
// a result value must be realm-native: its constructor chain either throws (we cut
// Function.prototype.constructor) or evaluates in the sandbox realm, where the host
// process and require do not exist
const v = await agent("esc-target").ask("escape probe");
let realmOnly = false;
try {
  const F = v.constructor.constructor;
  realmOnly = F("return typeof pro" + "cess")() === "undefined" && F("return typeof req" + "uire")() === "undefined";
} catch {
  realmOnly = true;
}
return { realmOnly };
`, { name: "escape" });
  const snap = run.snapshot();
  assert.equal(snap.status, "completed");
  assert.deepEqual(JSON.parse(JSON.stringify(snap.result)), { realmOnly: true });
});

test("typed ask results are validated against the declared interface", async () => {
  // the stub returns {approved, feedback}; ask for a different shape and the corrective
  // retry runs — and the final error names the required fields when both fail... here the
  // retry returns the same shape, so a wrong-declaration ask must error with the fields listed
  const run = await runScript(`
interface Wrong { totallyDifferentField: string }
const v = await agent("shape-miss").ask<Wrong>("NEVERJSON shape probe");
return v;
`, { name: "shape" });
  assert.equal(run.meta.status, "errored");
  assert.match(JSON.stringify(run.snapshot().error), /never produced JSON matching type Wrong/);
  assert.match(JSON.stringify(run.snapshot().error), /totallyDifferentField/);
});

test("artifact.chart publishes a rendered table and lands in the snapshot", async () => {
  const run = await runScript(`
await artifact.chart("perf", { title: "Latency by round", points: [{ label: "r1", value: 30 }, { label: "r2", value: 90 }] }, { primary: true });
return "charted";
`, { name: "chart" });
  const snap = run.snapshot();
  assert.equal(snap.status, "completed");
  const chart = snap.artifacts.find((a) => a.id === "perf");
  assert.equal(chart.kind, "chart");
  assert.equal(chart.primary, true);
  const content = fs.readFileSync(chart.path, "utf8");
  assert.match(content, /Latency by round/);
  assert.match(content, /\| r2 \| 90 /);
  assert.ok(content.includes("##############################")); // 30/90 scaled to max
  // a spec whose points are not an array rejects catchably at runtime
  // (a spec missing points outright is rejected by the typechecker instead)
  const run2 = await runScript(`
let caught = false;
try { await artifact.chart("bad", { points: "nope" as never }); } catch { caught = true; }
return caught;
`, { name: "chart-bad" });
  assert.equal(run2.snapshot().result, true);
});

test("the snapshot carries a phase timeline and a per-agent cost breakdown", async () => {
  const run = await runScript(`
phase("First stage");
const a = await agent("alpha").ask("alpha work");
phase("Second stage");
const b = await agent("beta").ask("beta work");
await world.run("node", ["-v"]);
return "done";
`, { name: "timeline" });
  const snap = run.snapshot();
  const timeline = snap.phasesTimeline;
  assert.deepEqual(timeline.map((p) => p.name), ["First stage", "Second stage"]);
  assert.equal(timeline[0].asks, 1);
  assert.equal(timeline[1].asks, 1);
  assert.equal(timeline[1].worldRuns, 1);
  const agents = snap.agents;
  assert.deepEqual(agents.map((a) => a.name), ["alpha", "beta"]);
  assert.equal(agents[0].asks, 1);
  assert.equal(agents[0].tokens, 1234);
  assert.equal(agents[0].cachedTokens, 500);
});

test("a token budget cap stops the run and an amend that raises it continues", async () => {
  const script = `
await agent("b1").ask("first budget ask");
await agent("b2").ask("second budget ask");
return "both done";
`;
  // the stub reports 1234 tokens per ask: a 1500 cap trips after the second one
  const run = await runScript(script, { name: "capped", maxTokens: 1500 });
  assert.equal(run.meta.status, "stopped");
  assert.match(run.meta.stopReason, /budget_exceeded \(2468\/1500/);
  const snap = run.snapshot();
  assert.deepEqual(snap.budget, { cap: 1500, spent: 2468 });
  assert.match(fs.readFileSync(path.join(run.dir, "live.log"), "utf8"), /budget exceeded/);
  // raising the cap via amend imports the journal: both settled asks replay free
  const revised = engine.amendRun(run, { maxTokens: 10000 });
  await waitFor(() => ["completed", "stopped"].includes(revised.meta.status));
  assert.equal(revised.meta.status, "completed");
  assert.equal(revised.snapshot().result, "both done");
  assert.ok(revised.snapshot().replayedAsks >= 1);
});

test("an uncapped run never stops on budget", async () => {
  const run = await runScript(`
await agent("u1").ask("uncapped ask");
return "fine";
`, { name: "uncapped" });
  assert.equal(run.meta.status, "completed");
  assert.equal(run.snapshot().budget, undefined);
});

test("model routing: the table decides which codex -m each subagent runs on", async () => {
  const run = await runScript(`
const ROUTES = { judge: "m-judge", scout: "m-scout" } as const;
interface Routed { kind: "judge" | "scout" }
const r1 = await agent("judy", { model: model("judge", ROUTES) }).ask("route judge");
const r2 = await agent("scouty", { model: model("scout", ROUTES) }).ask("route scout");
const r3 = await agent("plain").ask("no explicit model");
return [r1, r2, r3].length;
`, { name: "routing" });
  assert.equal(run.meta.status, "completed");
  const calls = readStubCalls(ws).filter((c) => /route (judge|scout)|no explicit model/.test(c.prompt));
  assert.equal(calls.find((c) => c.prompt.includes("route judge")).model, "m-judge");
  assert.equal(calls.find((c) => c.prompt.includes("route scout")).model, "m-scout");
  assert.equal(calls.find((c) => c.prompt.includes("no explicit model")).model, null);
  // journal and per-agent breakdown record the model that actually ran
  const journal = run.journal.all().filter((e) => e.k === "ask");
  assert.deepEqual(journal.map((e) => e.model), ["m-judge", "m-scout", undefined]);
  const agents = Object.fromEntries(run.snapshot().agents.map((a) => [a.name, a.model]));
  assert.deepEqual(agents, { judy: "m-judge", scouty: "m-scout", plain: undefined });
});

test("the run-level model applies where an agent declares none; amending a table value re-routes", async () => {
  const engine2 = new Engine(ws);
  const run = await (async () => {
    const r = engine2.createRun({
      name: "routed-default",
      model: "m-run-default",
      script: `
const ROUTES = { judge: "m-a" } as const;
await agent("one", { model: model("judge", ROUTES) }).ask("first routed");
await agent("two").ask("inherits run default");
return "done";
`,
    });
    await r.startExecution();
    await waitFor(() => ["completed", "errored"].includes(r.meta.status));
    return r;
  })();
  assert.equal(run.meta.status, "completed");
  const models = readStubCalls(ws).filter((c) => /first routed|inherits run default/.test(c.prompt)).map((c) => c.model);
  assert.deepEqual(models, ["m-a", "m-run-default"]);
  // amend the table value: the routed agent's cache key changes (model is part of it) and re-dispatches on the new model
  const revised = engine2.amendRun(run, {
    script: `
const ROUTES = { judge: "m-b" } as const;
await agent("one", { model: model("judge", ROUTES) }).ask("first routed");
await agent("two").ask("inherits run default");
return "done";
`,
  });
  await waitFor(() => ["completed", "errored"].includes(revised.meta.status));
  assert.equal(revised.meta.status, "completed");
  const after = readStubCalls(ws).filter((c) => /first routed/.test(c.prompt)).map((c) => c.model);
  assert.deepEqual(after, ["m-a", "m-b"]); // re-routed, while the default agent replayed free
  assert.ok(revised.snapshot().replayedAsks >= 1);
});

test("codex event-stream warnings are recorded and surface in the snapshot", async () => {
  const run = await runScript(`
const v = await agent("warned").ask("CONFIGWARN probe");
return v;
`, { name: "warn" });
  // the stub does not emit warnings; simulate what a real stream would carry
  run.recordWarning("Codex is ignoring 1 unrecognized configuration setting. Check for typos.");
  run.recordWarning("Codex is ignoring 1 unrecognized configuration setting. Check for typos.");
  assert.equal(run.snapshot().warnings.length, 1);
  assert.match(run.snapshot().warnings[0], /unrecognized configuration setting/);
  assert.match(fs.readFileSync(path.join(run.dir, "live.log"), "utf8"), /warning: .*unrecognized/);
});

test("an unanswered escalation survives a process restart: re-parked, not re-dispatched", async () => {
  const run = engine.createRun({
    name: "restart-esc",
    script: `
const a = await agent("rst").ask("ESCALATE survive the restart");
return a;
`,
  });
  void run.startExecution();
  await waitFor(() => run.questionsPending.size === 1);
  const qid = [...run.questionsPending.keys()][0];
  const callsAtCrash = readStubCalls(ws).length;
  // the owning process "dies": a fresh Engine loads the run from disk, status still running
  const engine2 = new Engine(ws);
  const loaded = engine2.getRun(run.id);
  assert.equal(loaded.meta.status, "running");
  loaded.resume();
  await waitFor(() => loaded.questionsPending.size === 1);
  // same question id, and the subagent was NOT asked again
  assert.deepEqual([...loaded.questionsPending.keys()], [qid]);
  assert.equal(readStubCalls(ws).length, callsAtCrash);
  const liveText = fs.readFileSync(path.join(loaded.dir, "live.log"), "utf8");
  assert.match(liveText, /re-parked after restart/);
  loaded.answerQuestion(qid, "Use 94.");
  await waitFor(() => loaded.meta.status === "completed");
  assert.equal(loaded.snapshot().result, "Use 94.");
  // the escalated ask settled with the answer in the journal, so still no extra dispatch
  assert.equal(readStubCalls(ws).length, callsAtCrash);
});

test("live.log tells the run's story for a human tailing it", async () => {
  const run = await runScript(`
phase("Do the work");
log("narrating for humans");
const v = await world.run("node", ["-v"]);
report({ done: v.exitCode === 0 });
return "ok";
`, { name: "lively" });
  const snap = run.snapshot();
  assert.ok(snap.liveLog.endsWith(path.join("live.log")), "snapshot names the live log path");
  const text = fs.readFileSync(path.join(run.dir, "live.log"), "utf8");
  assert.match(text, /--- run "lively" .* started ---/);
  assert.match(text, /phase: Do the work/);
  assert.match(text, /narrating for humans/);
  assert.match(text, /world\.run node -v → exit 0/);
  assert.match(text, /status: completed/);
  // every line is timestamped for tail -f
  for (const line of text.trim().split("\n")) assert.match(line, /^\[\d{2}:\d{2}:\d{2}\] /);
});
