import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { setupStub, makeWorkspace, stubLogPath, readStubCalls, waitFor, workflowFixture } from "./helpers.mjs";

let ws;
let engine;

before(() => {
  ws = makeWorkspace("wf-engine");
  setupStub(path.join(ws, ".stub"));
  process.env.WF_STUB_LOG = stubLogPath(ws);
  engine = new Engine(ws);
});

after(() => {
  delete process.env.WF_STUB_LOG;
  try { fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
});

const runScript = async (script, opts = {}) => {
  const run = engine.createRun({ name: opts.name ?? "t", script: workflowFixture(script), ...opts });
  await run.startExecution();
  await waitFor(() => ["completed", "errored", "waiting_holes", "stopped"].includes(run.meta.status) && !run.isLive());
  return run;
};

test("a full run: typed ask, gate, phases, logs, reports, result", async () => {
  const run = await runScript(`
interface Verdict { approved: boolean; feedback: string }
phase("Judge the change");
const judge = agent("judge", { system: "You judge." });
const v = await judge.ask<Verdict>("Judge this change.");
phase("Check the gate");
const check = await world.run("node", ["-v"]);
log("exit", check.exitCode);
report({ approved: v.approved });
return { done: true, feedback: v.feedback };
`);
  const snap = run.snapshot();
  assert.equal(snap.status, "completed");
  // the result object comes from the vm realm: compare through JSON, as MCP would
  assert.deepEqual(JSON.parse(JSON.stringify(snap.result)), { done: true, feedback: "looks fine" });
  assert.deepEqual(snap.phases, ["Judge the change", "Check the gate"]);
  assert.match(snap.log.at(-1), /exit 0/);
  assert.deepEqual(JSON.parse(JSON.stringify(snap.reports.at(-1))), { item: { approved: true } });
  assert.equal(snap.tokens, 1234);
});

test("nested visits retain their parent, reset the inner counter and survive reload", async () => {
  const run = await runScript(`
for (let outer = 1; outer <= 2; outer++) {
  phase("Outer");
  for (let inner = 1; inner <= 2; inner++) {
    phase("Inner");
    if (inner === 1) continue;
    if (outer === 1) break;
  }
}`);
  const visits = run.snapshot().phaseInstances;
  const outer = visits.filter(v => v.name === "Outer");
  const inner = visits.filter(v => v.name === "Inner");
  assert.deepEqual(inner.map(v => v.loopPath.map(p => p.iteration)), [[1, 1], [1, 2], [2, 1], [2, 2]]);
  assert.deepEqual(inner.map(v => v.iteration), [1, 2, 1, 2]);
  assert.equal(new Set(visits.map(v => v.visitId)).size, 6);
  assert.deepEqual(inner.map(v => v.parentVisitId), outer.flatMap(v => [v.visitId, v.visitId]));
  assert.deepEqual(inner.map(v => v.exitReason), ["continue", "break", "continue", "condition"]);
  assert.deepEqual(inner.map(v => v.branchId.split("-").at(-1)), ["then", "then", "then", "else"]);
  assert.deepEqual(new Engine(ws).getRun(run.id).snapshot().phaseInstances, visits);
});

test("only the chosen switch arm and if branch are recorded, even on fallthrough", async () => {
  const run = await runScript(`
let calls = 0;
for (let i = 0; i < 2; i++) {
  phase("Route");
  switch (++calls) {
    case 1:
    case 3: phase("First"); break;
    default: phase("Second");
  }
  if (++calls < 3) { calls++; } else { return calls; }
}`);
  const visits = run.snapshot().phaseInstances;
  assert.equal(run.snapshot().result, 5);
  assert.deepEqual(visits.map(v => v.name), ["Route", "First", "Route", "Second"]);
  assert.match(visits[0].branchId, /^switch-\d+-case-1$/);
  assert.match(visits[1].branchId, /^if-\d+-then$/);
  assert.match(visits[2].branchId, /^switch-\d+-default$/);
  assert.match(visits[3].branchId, /^if-\d+-else$/);
  assert.equal(visits[3].exitReason, "return");
  assert.equal(visits[1].previousVisitId, visits[0].visitId);
  assert.equal(visits[2].previousVisitId, visits[1].visitId);
});

test("a branch leading into a loop belongs to its inner visit and never leaks out", async () => {
  const run = await runScript(`
if (true) { for (let i = 0; i < 0; i++) phase("Skipped"); }
phase("After");
phase("Check");
if (true) { for (let i = 0; i < 1; i++) phase("In"); }
phase("Out");`);
  const [after, , inside, outside] = run.snapshot().phaseInstances;
  assert.match(inside.branchId, /^if-\d+-then$/);
  assert.equal(outside.branchId, undefined);
  assert.equal(after.branchId, undefined);
});

test("a return from finally overrides the pending loop break", async () => {
  const run = await runScript('while (true) { phase("X"); try { break; } finally { return 1; } }');
  assert.equal(run.snapshot().result, 1);
  assert.equal(run.snapshot().phaseInstances[0].exitReason, "return");
});

test("a break in finally cancels the pending return for enclosing loops", async () => {
  const run = await runScript(`
for (let i = 0; i < 2; i++) {
  phase("Outer");
  while (true) { phase("Inner"); try { return 1; } finally { break; } }
}
return 2;`);
  assert.equal(run.snapshot().result, 2);
  assert.deepEqual(run.snapshot().phaseInstances.map(v => v.exitReason), [undefined, "break", "condition", "break"]);
});

test("a final pass without a marker still records the loop exit", async () => {
  const run = await runScript('for (let i = 0; i < 2; i++) { if (i === 0) phase("X"); if (i === 1) break; }');
  const visits = run.snapshot().phaseInstances;
  assert.equal(visits.length, 1);
  assert.equal(visits[0].exitReason, "break");
});

test("an exception leaving the tracked loop preserves the original error", async () => {
  const run = await runScript('while (true) { phase("Fail"); throw new Error("expected error"); }');
  assert.equal(run.snapshot().phaseInstances[0].exitReason, "error");
  assert.match(run.snapshot().error.message, /expected error/);
});

test("labeled control flow crosses only the loops it leaves", async () => {
  const run = await runScript(`
outer: for (let i = 0; i < 3; i++) {
  phase("Outer");
  while (true) {
    phase("Inner");
    if (i === 0) continue outer;
    break outer;
  }
}`);
  assert.deepEqual(run.snapshot().phaseInstances.map(v => v.exitReason), ["continue", "continue", "break", "break"]);
});

test("parallel visits of the same phase keep ask, command and report ownership across awaits", async () => {
  const run = await runScript(`
async function first() {
  phase("Test");
  await Promise.resolve();
  await agent("slow").ask("SLOW first");
  await world.run("node", ["-v"]);
  report("slow");
}
async function second() {
  phase("Test");
  await agent("fast").ask("second");
  report("fast");
}
await Promise.all([first(), second()]);`, { maxConcurrency: 2 });
  const snap = run.snapshot();
  assert.equal(snap.status, "completed", JSON.stringify(snap.error));
  const [first, second] = snap.phaseInstances;
  assert.ok(first.visitId && second.visitId && first.visitId !== second.visitId);
  assert.equal(second.previousVisitId, undefined);
  const entries = run.journal.all();
  for (const kind of ["ask", "report"]) {
    assert.deepEqual(entries.filter(e => e.k === kind).map(e => e.visitId), [second.visitId, first.visitId]);
  }
  assert.equal(entries.find(e => e.k === "run").visitId, first.visitId);
  for (const agent of snap.monitor.agents) {
    assert.equal(agent.visitId, agent.agent === "slow" ? first.visitId : second.visitId);
    assert.ok(run.agentOutput({ askId: agent.id }).events.every(e => e.visitId === agent.visitId));
  }
});

test("status distinguishes history access from the CLI sandbox", async () => {
  const run = await runScript('return await agent().ask("permissions");', { sandbox: "read-only", worldCommands: "deny" });
  assert.deepEqual(run.snapshot().permissions, { historyReadOnly: false, subagentSandbox: "read-only", worldCommands: "deny" });
  assert.ok(readStubCalls(ws).at(-1).args.includes("read-only"));
  assert.ok(!run.journal.all().some((e) => e.k === "ask_started"));
});

test("a launch configuration error leaves no uncertain write", async () => {
  const previous = process.env.CODEX_WF_MAX_TURN_MS;
  process.env.CODEX_WF_MAX_TURN_MS = "-1";
  try {
    const calls = readStubCalls(ws).length;
    const run = await runScript('return await agent("writer").ask("prelaunch");');
    assert.match(run.snapshot().error.message, /CODEX_WF_MAX_TURN_MS/);
    assert.equal(new Engine(ws).getRun(run.id).snapshot().writeOutcome, undefined);
    assert.equal(readStubCalls(ws).length, calls);
  } finally {
    if (previous === undefined) delete process.env.CODEX_WF_MAX_TURN_MS;
    else process.env.CODEX_WF_MAX_TURN_MS = previous;
  }
});

test("untyped asks return the raw text", async () => {
  const run = await runScript(`const t = await agent().ask("just prose"); return t;`);
  assert.equal(run.snapshot().status, "completed");
  assert.match(run.snapshot().result, /^ok: just prose/);
});

test("a typed ask retries once on a non-JSON reply", async () => {
  const run = await runScript(`
interface Verdict { approved: boolean; feedback: string }
const v = await agent("bad").ask<Verdict>("BADJSON task");
return v;
`);
  const snap = run.snapshot();
  assert.equal(snap.status, "completed");
  assert.deepEqual(JSON.parse(JSON.stringify(snap.result)), { approved: true, feedback: "looks fine" });
  // two stub calls: the bad reply and the corrective turn
  const mine = readStubCalls(ws).filter((c) => c.prompt.includes("BADJSON") || c.prompt.includes("Reply again"));
  assert.equal(mine.length, 2);
});

test("the token budget includes both attempts of a corrective retry", async () => {
  const prompt = "BADJSON corrective budget";
  const callsBefore = readStubCalls(ws).length;
  const run = await runScript(`
interface Verdict { approved: boolean; feedback: string }
return await agent("correction").ask<Verdict>("${prompt}");
`, { maxTokens: 1500 });

  assert.equal(run.meta.status, "stopped");
  assert.match(run.meta.stopReason, /budget_exceeded \(2468\/1500 tokens\)/);
  const restored = new Engine(ws).getRun(run.id);
  const snapshot = restored.snapshot();
  assert.deepEqual(snapshot.budget, { cap: 1500, spent: 2468 });
  assert.equal(snapshot.writeOutcome, undefined);
  assert.deepEqual(restored.journal.all().filter((e) => e.k.startsWith("ask")).map((e) => [e.k, e.attempt]),
    [["ask_started", 1], ["ask_finished", 1], ["ask_started", 2], ["ask", 2]]);
  assert.equal(snapshot.tokens, 2468);
  assert.equal(snapshot.cachedTokens, 1000);
  assert.equal(restored.journal.all().filter((entry) => entry.k === "ask").length, 1);

  const replayed = engine.amendRun(run, { maxTokens: 1 });
  await waitFor(() => replayed.meta.status === "completed");
  assert.deepEqual(replayed.snapshot().budget, { cap: 1, spent: 0 });
  assert.equal(replayed.snapshot().replayedAsks, 1);
  assert.equal(readStubCalls(ws).length - callsBefore, 2);
});

test("a typed ask that never yields JSON errors the run", async () => {
  const run = await runScript(`
interface Verdict { approved: boolean }
const v = await agent("bad2").ask<Verdict>("NEVERJSON task");
return v;
`, { name: "never-json" });
  assert.equal(run.meta.status, "errored");
  assert.match(JSON.stringify(run.snapshot().error), /never produced JSON/);
});

test("duplicate computed agent names fail at runtime", async () => {
  const run = await runScript(`
const a = agent("dup" + "x");
await a.ask("first");
const b = agent("dup" + "x");
await b.ask("second");
return "never";
`);
  const snap = run.snapshot();
  assert.equal(snap.status, "errored");
  assert.match(JSON.stringify(snap.error), /duplicate subagent name/);
});

test("compile failures error the run without any ask", async () => {
  const callsBefore = readStubCalls(ws).length;
  const run = await runScript(`const t = Date.now(); return t;`);
  assert.equal(run.meta.status, "errored");
  assert.match(JSON.stringify(run.snapshot().error), /no longer compiles|Date/);
  assert.equal(readStubCalls(ws).length, callsBefore, "no subagent ran for a script that does not compile");
});

test("escalation parks only the ask and the answer arrives verbatim", async () => {
  const run = engine.createRun({
    name: "esc",
    script: workflowFixture(`
phase("Hit the gate");
const ans = await agent("worker").ask("ESCALATE the threshold question");
log("got", ans);
return ans;
`),
  });
  void run.startExecution();
  // the question must be pending while the run keeps its running status
  await waitFor(() => run.questionsPending.size === 1);
  const q = [...run.questionsPending.values()][0];
  assert.match(q.id, /^dwfq-/);
  assert.equal(q.question, "Threshold 94 or 96?");
  assert.equal(q.agent, "worker");
  run.answerQuestion(q.id, "Use 94.");
  await waitFor(() => run.meta.status === "completed" && !run.isLive());
  assert.equal(run.snapshot().result, "Use 94.");
});

test("holes park the run and a fill replays from the journal", async () => {
  const run = await runScript(`
phase("Gather");
const info = await agent("scout").ask("scout the area");
return await hole<string>("decide next", ` + "`scout said ${info}`" + `);
`);
  assert.equal(run.meta.status, "waiting_holes");
  const snap = run.snapshot();
  assert.equal(snap.holes.length, 1);
  assert.equal(snap.holes[0].name, "decide next");
  const asksBefore = readStubCalls(ws).length;
  const fill = run.fillHole("decide next", `return "filled with: " + info.slice(0, 10);`);
  assert.deepEqual(fill, { ok: true, restarted: true });
  await waitFor(() => run.meta.status === "completed");
  assert.match(run.snapshot().result, /^filled with: /);
  // the scout ask replayed from the journal: no new stub calls
  assert.equal(readStubCalls(ws).length, asksBefore);
  assert.ok(run.snapshot().replayedAsks >= 1);
  const { phaseInstances, monitor, tokens } = new Engine(ws).getRun(run.id).snapshot();
  const [past, now] = phaseInstances.filter(v => v.name === "Gather");
  assert.ok(past.historical && !now.historical && past.visitId !== now.visitId);
  assert.equal(monitor.agents[0].visitId, now.visitId);
  assert.equal(run.journal.all().find(e => e.k === "ask").visitId, past.visitId);
  assert.equal(tokens, 1234);
});

test("a hole fill with bad diagnostics does not splice", async () => {
  const run = await runScript(`
const one = await agent("a1").ask("step one");
return await hole<string>("broken fill", "…");
`);
  assert.equal(run.meta.status, "waiting_holes");
  const bad = run.fillHole("broken fill", `return thisDoesNotExist;`);
  assert.equal(bad.ok, false);
  assert.match(bad.diagnostics, /thisDoesNotExist/);
  assert.equal(run.meta.status, "waiting_holes");
  // the good fill still works afterwards
  run.fillHole("broken fill", `return "ok";`);
  await waitFor(() => run.meta.status === "completed");
});

test("amend imports finished work; unchanged asks replay, changed ones re-run", async () => {
  const run = await runScript(`
const a = await agent("alpha").ask("unchanged ask");
const b = await agent("beta").ask("original beta ask");
return [a, b];
`);
  assert.equal(run.meta.status, "completed");
  const callsAfterFirst = readStubCalls(ws).length;
  const revised = engine.amendRun(run, {
    script: workflowFixture(`
const a = await agent("alpha").ask("unchanged ask");
const b = await agent("beta").ask("REVISED beta ask");
return [a, b];
`),
  });
  await waitFor(() => revised.meta.status === "completed");
  assert.equal(run.meta.status, "superseded");
  assert.equal(run.meta.supersededBy, revised.id);
  assert.equal(revised.meta.supersedes, run.id);
  // exactly one new stub call: alpha replayed, beta re-dispatched
  assert.equal(readStubCalls(ws).length, callsAfterFirst + 1);
  assert.ok(revised.snapshot().replayedAsks >= 1);
  const calls = readStubCalls(ws);
  assert.match(calls.at(-1).prompt, /REVISED beta ask/);
});

test("an amendment replays inherited asks after reopening and in the next amendment", async () => {
  const prompt = "replay through amendment chain";
  const ask = `const result = await agent("worker").ask("${prompt}");`;
  const original = await runScript(`${ask} return result;`);
  assert.equal(original.snapshot().result, `ok: ${prompt}`);

  const first = engine.amendRun(original, {
    script: workflowFixture(`${ask} await hole<void>("continue", "Continue"); return result;`),
  });
  await waitFor(() => first.meta.status === "waiting_holes");

  const restarted = new Engine(ws);
  const reopened = restarted.getRun(first.id);
  assert.deepEqual(reopened.fillHole("continue", "return;"), { ok: true, restarted: true });
  await waitFor(() => reopened.meta.status === "completed");
  const next = restarted.amendRun(reopened, { name: "next revision" });
  await waitFor(() => next.meta.status === "completed");

  assert.equal(readStubCalls(ws).filter((call) => call.prompt.includes(prompt)).length, 1);
  for (const run of [reopened, next]) {
    assert.equal(run.snapshot().result, `ok: ${prompt}`);
    assert.equal(run.snapshot().replayedAsks, 1);
    assert.equal(run.spentTokens(), 0);
  }
});

test("amending an active run leaves its predecessor superseded after cancellation", async () => {
  for (const script of ["await new Promise<void>(() => {});", "return 1;"]) {
    const run = engine.createRun({ name: "active amendment", script: workflowFixture(script) });
    const execution = run.startExecution();
    await Promise.resolve();
    assert.equal(run.meta.status, "running");

    const successor = engine.amendRun(run, { script: workflowFixture("return 42;") });
    await execution;
    await waitFor(() => successor.meta.status === "completed");

    const restored = new Engine(ws).getRun(run.id);
    assert.equal(restored.meta.status, "superseded", script);
    assert.equal(restored.meta.supersededBy, successor.id);
    assert.deepEqual(restored.journal.all().filter((entry) => entry.k === "status").map((entry) => entry.status), ["running", "superseded"]);
  }
});

test("channels pipeline between stages", async () => {
  const run = await runScript(`
interface Fact { approved: boolean; feedback: string }
const facts = channel<Fact>("facts");
const seen: Fact[] = [];
const produce = future(async () => {
  try {
    for (let i = 0; i < 3; i++) {
      const f = await agent(\`researcher-\${i}\`).ask<Fact>("fact " + i);
      facts.send(f);
    }
  } finally {
    facts.close();
  }
});
const consume = future(async () => {
  for await (const f of facts) {
    seen.push(f);
  }
});
await Promise.all([produce, consume]);
return { count: seen.length };
`);
  const snap = run.snapshot();
  assert.equal(snap.status, "completed");
  assert.equal(snap.result.count, 3);
});

test("a channel consumer parks when its producer is waiting at a hole", async () => {
  const run = await runScript(`
const items = channel<string>("items");
const produce = future(async () => {
  try {
    items.send(await hole<string>("approval", "Fill the producer value"));
  } finally {
    items.close();
  }
});
const received: string[] = [];
for await (const item of items) received.push(item);
await produce;
return received;
`);

  assert.equal(run.meta.status, "waiting_holes", JSON.stringify(run.snapshot().error));
  assert.deepEqual(run.snapshot().holes.map((hole) => hole.name), ["approval"]);

  assert.deepEqual(run.fillHole("approval", 'return "accepted";'), { ok: true, restarted: true });
  await waitFor(() => !run.isLive());
  assert.equal(run.meta.status, "completed");
  assert.deepEqual(run.snapshot().result, ["accepted"]);
});

test("an unclosed channel fails the run as ChannelDeadlock", async () => {
  const run = await runScript(`
const ch = channel<number>("never-closed");
ch.send(1);
const got: number[] = [];
const consume = future(async () => {
  for await (const n of ch) { got.push(n); }
});
await consume;
return got;
`);
  assert.equal(run.meta.status, "errored");
  assert.equal(run.snapshot().error.name, "ChannelDeadlock");
});

test("a floating ask fails the run as UnawaitedWork", async () => {
  const run = await runScript(`
const p = agent("ghost").ask("nobody awaits me");
return "done anyway";
`);
  assert.equal(run.meta.status, "errored");
  assert.equal(run.snapshot().error.name, "UnawaitedWork");
});

test("a dropped file change event cannot cause a retry after a transient failure", async () => {
  const run = await runScript('return await agent("writer").ask("WRITE_THEN_FAIL");');
  const snapshot = new Engine(ws).getRun(run.id).snapshot();
  assert.equal(snapshot.modelFailure.category, "transient");
  assert.match(snapshot.warnings.join(" "), /oversized/);
  assert.equal(readStubCalls(ws).filter((c) => c.prompt.includes("WRITE_THEN_FAIL")).length, 1);
  assert.equal(fs.readFileSync(path.join(ws, "oversized.txt"), "utf8"), "edit\n");
  assert.equal(snapshot.writeOutcome, "unknown");
  assert.throws(() => run.resume(), /unknown/);
  assert.throws(() => engine.amendRun(run, {}), /unknown/);
});

test("an amendment must wait for a writable clarification to settle", async () => {
  const script = workflowFixture('return await agent("writer").ask("ESCALATE WRITE_THEN_WAIT");');
  const run = engine.createRun({ name: "clarify edit", script });
  fs.writeFileSync(path.join(ws, "release-reply"), "");
  const execution = run.startExecution();
  try {
    await waitFor(() => run.questionsPending.size === 1);
    const [id] = run.questionsPending.keys();
    const settings = { maxConcurrency: 1 };
    assert.throws(() => engine.amendRun(run, settings), /clarification/);
    run.stop("disconnect");
    await execution;
    const reopened = new Engine(ws).getRun(run.id);
    assert.throws(() => engine.amendRun(reopened, settings), /clarification/);
    reopened.resume();
    await waitFor(() => reopened.questionsPending.has(id));
    reopened.answerQuestion(id, "94");
    await waitFor(() => reopened.meta.status === "completed");
    const revised = engine.amendRun(reopened, settings);
    await waitFor(() => revised.meta.status === "completed");
    assert.equal(revised.snapshot().result, "94");
    assert.equal(fs.readFileSync(path.join(ws, "writes.txt"), "utf8"), "edit\n");
  } finally {
    if (run.isLive()) run.stop("test cleanup");
    await execution;
  }
});

test("a budget stop after answering a writable clarification explains how to continue safely", async () => {
  const script = workflowFixture('interface Verdict { approved: boolean } return await agent("writer").ask<Verdict>("ESCALATE budget");');
  const run = engine.createRun({ name: "clarification budget", script, maxTokens: 500 });
  const calls = readStubCalls(ws).length;
  const execution = run.startExecution();
  await waitFor(() => run.questionsPending.size === 1);
  run.answerQuestion([...run.questionsPending.keys()][0], "94");
  await execution;
  assert.match(run.meta.stopReason, /budget_exceeded \(1234\/500 tokens\)/);
  const reopened = new Engine(ws).getRun(run.id);
  assert.throws(() => engine.amendRun(reopened, { maxTokens: 3000 }),
    /budget.*owner.*workflow_create.*higher max_tokens.*remaining work/i);
  assert.equal(reopened.meta.supersededBy, undefined);
  assert.equal(readStubCalls(ws).length, calls + 1);
});

test("stopping an active writer blocks replay even if a late answer reaches the journal", async () => {
  const script = workflowFixture('return await agent("writer").ask("SLOW stopping-write");');
  const run = engine.createRun({ name: "stopping-write", script, sandbox: "danger-full-access" });
  const execution = run.startExecution();
  await waitFor(() => readStubCalls(ws).some((c) => c.prompt.includes("stopping-write")));
  assert.throws(() => engine.amendRun(run, {}), /active writable ask/);
  run.stop("user");
  await execution;
  const marker = run.journal.all().find((e) => e.k === "ask_started");
  assert.ok(marker?.executionId);
  run.journal.append({ ...marker, k: "ask", agent: "writer", seq: 1, prompt: "SLOW stopping-write", result: "late" });
  const restored = new Engine(ws).getRun(run.id);
  assert.equal(restored.snapshot().writeOutcome, "unknown");
  assert.equal(restored.journal.get(marker.key), undefined);
  assert.throws(() => restored.resume(), /unknown/);
  await assert.rejects(restored.startExecution(), /unknown/);
  assert.throws(() => engine.amendRun(restored, { completedSteps: "recompute" }), /unknown/);
  assert.equal(readStubCalls(ws).filter((c) => c.prompt.includes("stopping-write")).length, 1);
});

test("stop mid-read then resume replays the settled writable prefix", async () => {
  const run = engine.createRun({
    name: "stopme",
    script: workflowFixture(`
await agent("s1").ask("stop-first");
await agent("s2", { readOnly: true }).ask("stop-second SLOW");
return "done";
`),
  });
  void run.startExecution();
  await waitFor(() => readStubCalls(ws).some((c) => c.prompt.includes("stop-second")));
  run.stop("test");
  await waitFor(() => run.meta.status === "stopped");
  assert.equal(run.meta.stopReason, "test");
  const callsAtStop = readStubCalls(ws).length;
  assert.equal(run.journal.all().filter((e) => e.k === "ask_started").length, 1);
  assert.equal(run.snapshot().writeOutcome, undefined);
  run.resume();
  await waitFor(() => run.meta.status === "completed");
  // first ask replayed from the journal; the killed second ask re-dispatched once
  assert.equal(readStubCalls(ws).length, callsAtStop + 1);
  assert.ok(run.snapshot().replayedAsks >= 1);
  assert.equal(run.snapshot().result, "done");
});

test("world.run results replay from the journal across an amend", async () => {
  const marker = path.join(ws, "gate-marker.txt");
  fs.rmSync(marker, { force: true });
  const gate = `world.run("node", ["-e", "require('fs').appendFileSync('${marker.replace(/\\/g, "/")}', 'x')"])`;
  const run = await runScript(`
await ${gate};
await agent("only").ask("one ask");
return "ran";
`, { name: "gated" });
  assert.equal(run.meta.status, "completed");
  assert.equal(fs.readFileSync(marker, "utf8"), "x");
  const revised = engine.amendRun(run, {
    script: workflowFixture(`
await ${gate};
await agent("only").ask("one ask");
log("extra stage");
return "ran twice";
`),
  });
  await waitFor(() => revised.meta.status === "completed");
  // the gate replayed: still exactly one append
  assert.equal(fs.readFileSync(marker, "utf8"), "x");
});

test("artifact.markdown versions republishes and lands in the snapshot", async () => {
  const run = await runScript(`
await artifact.markdown("report", "# v1");
await artifact.markdown("report", "# v2", { title: "Report", primary: true });
return "artifacts done";
`);
  const snap = run.snapshot();
  assert.equal(snap.status, "completed");
  assert.equal(snap.artifacts.length, 1);
  assert.equal(snap.artifacts[0].version, 2);
  assert.equal(snap.artifacts[0].primary, true);
  const files = fs.readdirSync(path.join(run.dir, "artifacts"));
  assert.ok(files.includes("report.md") && files.includes("report.v2.md"));
});

test("artifact.file publishes an existing file and rejects a missing one catchably", async () => {
  const run = await runScript(`
await artifact.file("src", "src/a.ts", { title: "The source" });
let escaped = false;
try {
  await artifact.file("out", "../outside.txt");
} catch {
  escaped = true;
}
let missing = false;
try {
  await artifact.file("gone", "no-such-file.txt");
} catch {
  missing = true;
}
return { escaped, missing };
`);
  const snap = run.snapshot();
  assert.equal(snap.status, "completed");
  assert.deepEqual(JSON.parse(JSON.stringify(snap.result)), { escaped: true, missing: true });
  assert.equal(snap.artifacts.filter((a) => a.id === "src").length, 1);
});

test("a run reloads from disk with its journal view", async () => {
  const run = await runScript(`
log("persistent line");
await agent("disk").ask("from disk");
return await hole<string>("tail hole", "…");
`);
  assert.equal(run.meta.status, "waiting_holes");
  const engine2 = new Engine(ws);
  const loaded = engine2.getRun(run.id);
  const snap = loaded.snapshot();
  assert.equal(snap.status, "waiting_holes");
  assert.equal(snap.holes[0].name, "tail hole");
  assert.ok(snap.log.some((l) => l.includes("persistent line")));
});

test("waitChange resolves on timeout when nothing changes", async () => {
  const run = await runScript(`return 1;`);
  const start = Date.now();
  await run.waitChange(120);
  assert.ok(Date.now() - start >= 100);
});

test("listRuns orders newest first and includes statuses", async () => {
  const runs = engine.listRuns();
  assert.ok(runs.length >= 5);
  for (let i = 1; i < runs.length; i++) {
    assert.ok(runs[i - 1].meta.createdAt >= runs[i].meta.createdAt);
  }
  assert.ok(runs.every((r) => typeof r.meta.status === "string"));
});

test("resume refuses a completed run", async () => {
  const run = await runScript(`return 1;`);
  assert.throws(() => run.resume(), /only a stopped or interrupted run resumes/);
});

test("getRun rejects unknown ids", () => {
  assert.throws(() => engine.getRun("wf-nope"), /no workflow run/);
});
