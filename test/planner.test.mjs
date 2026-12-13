import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { Store } from "../dist/store.js";
import { callTool } from "../dist/tools.js";
import { planWorkflow, strategies } from "../dist/planner.js";
import { makeWorkspace, setupStub, stubLogPath, readStubCalls, waitFor, waitRun } from "./helpers.mjs";

function fixture(t) {
  const ws = makeWorkspace("wf-planner");
  const ctx = { engine: new Engine(ws), store: new Store(ws) };
  const old = { ...process.env };
  setupStub(path.join(ws, ".stub"));
  process.env.WF_STUB_LOG = stubLogPath(ws);
  t.after(async () => {
    await ctx.viewer?.close();
    for (const key of ["CODEX_BIN", "WF_STUB_LOG"]) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const call = (name, args) => callTool(ctx, name, args);
  const ok = async (name, args) => {
    const r = await call(name, args);
    assert.ok(!r.isError, r.text);
    return JSON.parse(r.text);
  };
  return { ws, call, ok, ctx };
}

test("one static ask site costs five turns in a five-pass workflow, including at launch", async t => {
  const { ws, ok, ctx } = fixture(t);
  const script = count => `for(let i=0;i<${count};i++){phase("Test");await agent().ask("inspect");}`;
  const prepare = count => ok("workflow_create", { script: script(count), max_tokens: 10_000 });
  const one = (await prepare(1)).summary.estimate;
  const huge = (await prepare(Number.MAX_SAFE_INTEGER)).summary.estimate;
  assert.ok(Number.isFinite(huge.costUSD) && huge.overBudget);
  const draft = await prepare(5);
  const { run_id, confirmation } = draft;
  const five = draft.summary.estimate;
  assert.deepEqual([one.asks, five.asks], [1, 5]);
  assert.equal(one.overBudget, false);
  assert.equal(five.overBudget, true);
  assert.equal(five.tokens, 30_022);
  assert.deepEqual(five.askRange, { min: 5, max: 5 });
  assert.deepEqual(five.waveRange, { min: 5, max: 5 });
  assert.deepEqual((await ok("workflow_draft", { run_id })).summary.estimate, five);
  const run = ctx.engine.getRun(run_id);
  assert.equal(run.meta.estimatedUSD, five.costUSD);
  assert.equal(readStubCalls(ws).length, 0);
  await ok("workflow_start", { run_id, confirmation });
  assert.equal(await waitRun(run), "completed", JSON.stringify(run.snapshot().error));
  assert.equal(run.snapshot().estimatedUSD, five.costUSD);
  const revised = await ok("workflow_amend", { run_id, max_tokens: 50_000 });
  assert.equal(revised.estimate.overBudget, false);
  assert.equal(revised.estimate.asks, 5);
  assert.deepEqual((await ok("workflow_amend", { run_id, script: script(1) })).estimate, one);
});

test("element access counts toward the token budget", async t => {
  const { ok } = fixture(t);
  const script = 'for(let i=0;i<5;i++) await agent()["ask"]("a");';
  const { summary } = await ok("workflow_create", { script, max_tokens: 10_000 });
  assert.deepEqual(summary.estimate.askRange, { min: 5, max: 5 });
  assert.equal(summary.estimate.overBudget, true);
});

test("type assertions and non-agent tasks preserve parallel ask waves", async t => {
  const { ok } = fixture(t);
  for (const tasks of ['[agent().ask("a"), agent().ask("b")] as const',
    '[agent().ask("a"), agent().ask("b"), files.read("a")]']) {
    const script = `for(let i=0;i<5;i++) await Promise.all(${tasks});`;
    const { summary } = await ok("workflow_create", { script, max_concurrency: 2 });
    assert.deepEqual(summary.estimate.askRange, { min: 10, max: 10 });
    assert.deepEqual(summary.estimate.waveRange, { min: 5, max: 5 });
    assert.equal(summary.estimate.maxConcurrent, 2);
  }
});

test("custom scripts group parallel waves per iteration and distinguish unknown bounds", async t => {
  const { ok } = fixture(t);
  const script = 'for(let i=0;i<2;i++) await Promise.all([agent().ask("a"),agent().ask("b"),agent().ask("c")]);';
  const draft = await ok("workflow_create", { script, max_concurrency: 2 });
  const parallel = draft.summary.estimate;
  assert.deepEqual(parallel.askRange, { min: 6, max: 6 });
  assert.deepEqual(parallel.waveRange, { min: 4, max: 4 });
  assert.equal(parallel.waves, 4);
  const changed = await ok("workflow_configure_draft", { run_id: draft.run_id, max_concurrency: 1 });
  assert.equal(changed.summary.estimate.waves, 6);
  assert.equal(changed.summary.estimate.tokens, parallel.tokens);
  const unknown = await ok("workflow_create", { script: 'while(await agent().ask<boolean>("more?")) {}' });
  const estimate = unknown.summary.estimate;
  assert.deepEqual(estimate.askRange, { min: 1, max: null });
  assert.deepEqual(estimate.waveRange, { min: 1, max: null });
  assert.equal(estimate.asks, 1);
  assert.match(estimate.basis, /unknown/i);
});

test("comparison takes precedence over changes across scopes", () => {
  const items = ["A", "B"];
  assert.equal(planWorkflow("Сравни варианты реализации", undefined, items).plan.strategy, "treesearch");
  assert.equal(planWorkflow("Compare ways to refactor", undefined, items).plan.strategy, "treesearch");
  assert.equal(planWorkflow("Сравни подходы к миграции", undefined, items).plan.strategy, "treesearch");
  assert.equal(planWorkflow("Исправь каждый модуль", undefined, items).plan.strategy, "hybrid");
  assert.equal(planWorkflow("Исправь каждый вариант реализации", undefined, items).plan.strategy, "hybrid");
  assert.equal(planWorkflow("Исправь инварианты в каждом модуле", undefined, items).plan.strategy, "hybrid");
  assert.equal(planWorkflow("Fix the Compare button in every module", undefined, items).plan.strategy, "hybrid");
  assert.equal(planWorkflow("Варианты архитектуры", undefined, items).plan.strategy, "treesearch");
});

test("voting takes precedence over changes across scopes and mentions of alternatives", () => {
  const items = ["A", "B"];
  assert.equal(planWorkflow("Проведи голосование по изменениям", undefined, items).plan.strategy, "consensus");
  assert.equal(planWorkflow("Проголосовать за изменения", undefined, items).plan.strategy, "consensus");
  assert.equal(planWorkflow("Vote on which alternative to implement", undefined, items).plan.strategy, "consensus");
  assert.equal(planWorkflow("Hold a round of voting on the fix", undefined, items).plan.strategy, "consensus");
  assert.equal(planWorkflow("Fix voting in every module", undefined, items).plan.strategy, "hybrid");
  assert.equal(planWorkflow("Voting on the proposal", undefined, items).plan.strategy, "consensus");
});

test("an explicit strategy overrides the task and the draft explains that choice", async t => {
  const { ws, ok } = fixture(t);
  const draft = await ok("workflow_plan", { task: "Сравни варианты реализации", items: ["A", "B"], strategy: "pipeline" });
  assert.equal(draft.summary.plan.strategy, "pipeline");
  assert.match(draft.summary.plan.reason, /explicit/i);
  assert.equal(readStubCalls(ws).length, 0);
});

test("all six plans compile to runnable drafts with verification and weighted parallel estimates", async t => {
  const { ws, ok } = fixture(t);
  const tasks = ["Review each module", "Summarize", "Исправь ошибку", "Reach consensus", "Compare alternatives", "Fix every module"];
  for (const [i, task] of tasks.entries()) {
    const draft = await ok("workflow_plan", { task, max_concurrency: 2, max_tokens: 1000, auto_confirm: true });
    assert.equal(draft.compiled, true, JSON.stringify(draft.diagnostics));
    assert.equal(draft.status, "awaiting_confirmation");
    const { plan, estimate, roles } = draft.summary;
    assert.equal(plan.strategy, strategies[i]);
    assert.match(plan.reason, /\S/);
    assert.deepEqual(plan.stages.flatMap(s => s.roles), roles);
    assert.equal(estimate.asks, roles.length);
    assert.equal(estimate.waves, plan.stages.reduce((n, s) => n + Math.ceil(s.roles.length / 2), 0));
    assert.ok(estimate.costUSD > 0 && estimate.minutes > 0 && estimate.overBudget);
    assert.equal(roles.at(-1), "verifier");
    assert.equal(draft.settings.sandbox, "read-only");
    assert.equal(draft.settings.worldCommands, "deny");
  }
  assert.equal(readStubCalls(ws).length, 0);
});

test("plan approval starts the reviewed script, narrowing all but the author to read-only", async t => {
  const { ws, ok, call, ctx } = fixture(t);
  const task = 'Review "a"\n`); world.run("node", []); //';
  const draft = await ok("workflow_plan", { task, items: ["first", "second"], sandbox: "workspace-write", max_concurrency: 2 });
  const { run_id } = draft;
  assert.equal(draft.summary.plan.strategy, "mapreduce");
  assert.deepEqual(draft.summary.commands, []);
  assert.equal((await call("workflow_start", { run_id })).isError, true);
  const revised = await ok("workflow_configure_draft", { run_id, max_concurrency: 1 });
  assert.equal(revised.summary.estimate.waves, 4);
  assert.equal((await call("workflow_start", { run_id, confirmation: draft.confirmation })).isError, true);
  await ok("workflow_start", { run_id, confirmation: revised.confirmation });
  const run = ctx.engine.getRun(run_id);
  assert.equal(await waitRun(run), "completed", run.id);
  assert.equal(run.snapshot().result.verification.approved, true);
  assert.deepEqual(readStubCalls(ws).map(c => c.args[2]), ["read-only", "read-only", "workspace-write", "read-only"]);
});

test("a negative independent verdict blocks completion and leaves its evidence", async t => {
  const { ok, ctx } = fixture(t);
  const { run_id, confirmation, script } = await ok("workflow_plan", { task: "REJECT_ALWAYS" });
  assert.equal(script, planWorkflow("REJECT_ALWAYS", undefined, undefined, false, 1).script);
  await ok("workflow_start", { run_id, confirmation });
  const run = ctx.engine.getRun(run_id);
  assert.equal(await waitRun(run), "errored");
  assert.match(run.snapshot().error.message, /Verification failed: missing tests/);
  assert.equal(run.snapshot().reports.at(-1).item.approved, false);
});

test("one optional revision reuses the author and sends the revised result to a fresh verifier", async t => {
  const { ws, ok, ctx, call } = fixture(t);
  const { run_id, confirmation, summary } = await ok("workflow_plan", {
    task: "REJECT_ONCE", sandbox: "workspace-write", max_verification_rounds: 2, max_tokens: 25_000,
  });
  assert.equal((await call("workflow_start", { run_id })).isError, true);
  assert.equal(readStubCalls(ws).length, 0);
  await ok("workflow_start", { run_id, confirmation });
  const run = ctx.engine.getRun(run_id);
  assert.equal(await waitRun(run), "completed", run.snapshot().error?.message);
  const roles = run.journal.all().filter(e => e.k === "ask").slice(1).map(e => e.agent);
  assert.deepEqual(roles, ["author", "verifier-1", "author", "verifier-2"]);
  assert.deepEqual(summary.plan.stages.slice(1).flatMap(s => s.roles), roles);
  assert.deepEqual(summary.estimate.askRange, { min: 3, max: 5 });
  assert.deepEqual(summary.estimate.waveRange, { min: 3, max: 5 });
  assert.equal(summary.estimate.overBudget, true);
  const calls = readStubCalls(ws);
  assert.deepEqual(calls.map(c => c.resumed ? "resume" : c.args[2]),
    ["read-only", "workspace-write", "read-only", "resume", "read-only"]);
  assert.match(calls[3].prompt, /missing tests/);
  const { result, reports } = run.snapshot();
  assert.equal(result.result, "revised answer");
  assert.equal(result.verification.approved, true);
  assert.deepEqual(reports.map(r => [r.tag, r.item.approved]), [["verification", false], ["verification", true]]);
});

test("two rounds stop on approval, repeated feedback, missing evidence or the token cap", async t => {
  const { ws, ok, ctx } = fixture(t);
  for (const [task, status, count, reason, max_tokens] of [
    ["Evaluate", "completed", 3],
    ["REJECT_ALWAYS", "errored", 5, /repeated.*missing tests/i],
    ["EMPTY_FEEDBACK", "errored", 3, /Verification failed/],
    ["REJECT_ONCE EMPTY_FEEDBACK", "errored", 5, /Verification failed/],
    ["REJECT_ONCE", "stopped", 3, /budget_exceeded/, 3 * 1234],
  ]) {
    const before = readStubCalls(ws).length;
    const { run_id, confirmation } = await ok("workflow_plan", { task, max_verification_rounds: 2, max_tokens });
    await ok("workflow_start", { run_id, confirmation });
    const run = ctx.engine.getRun(run_id);
    assert.equal(await waitRun(run, ["completed", "errored", "stopped"]), status, task);
    if (reason) assert.match(run.meta.stopReason ?? run.snapshot().error.message, reason);
    const calls = readStubCalls(ws).slice(before);
    assert.equal(calls.length, count);
    assert.ok(calls.every(c => c.resumed || c.args[2] === "read-only"));
    assert.equal(run.snapshot().reports.length, count === 5 ? 2 : 1);
  }
});

test("pause after verification holds the revision until resume without replaying the first round", async t => {
  const { ws, ok, ctx } = fixture(t);
  const { run_id, confirmation } = await ok("workflow_plan", { task: "REJECT_ONCE", max_verification_rounds: 2 });
  const run = ctx.engine.getRun(run_id);
  const pauseOnVerdict = () => {
    if (!run.snapshot().reports.length) return;
    run.events.off("change", pauseOnVerdict);
    run.pause();
  };
  run.events.on("change", pauseOnVerdict);
  try {
    await ok("workflow_start", { run_id, confirmation });
    await waitFor(() => run.dispatchGate);
    assert.equal(run.meta.pauseState, "paused");
    assert.equal(readStubCalls(ws).length, 3);
    await ok("workflow_resume", { run_id });
    assert.equal(await waitRun(run), "completed");
    assert.equal(readStubCalls(ws).length, 5);
    assert.equal(run.snapshot().tokens, 5 * 1234);
    assert.equal(run.snapshot().replayedAsks, 0);
  } finally {
    if (run.isLive()) run.stop("cleanup");
  }
});

test("numbered tasks become separate scopes, reviewers tally votes and rank branches", async t => {
  const { ws, ok, ctx } = fixture(t);
  const file = path.join(ws, ".stub", "codex-stub.mjs");
  const marker = 'if (outFile && !stdin.includes("NOREPLY"))';
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(marker, `
if (task.startsWith("Stress-test this approach")) reply = JSON.stringify({ score: stdin.includes("Focus: One") ? 4 : 9, rationale: "checked" });
` + marker));
  for (const strategy of ["consensus", "treesearch"]) {
    const draft = await ok("workflow_plan", { task: "Compare\n1. One\n2. Two", strategy });
    assert.equal(draft.summary.plan.stages[0].roles.length, 2);
    const { run_id, confirmation } = draft;
    await ok("workflow_start", { run_id, confirmation });
    const run = ctx.engine.getRun(run_id);
    assert.equal(await waitRun(run), "completed", JSON.stringify(run.snapshot().error));
    const { item } = run.snapshot().reports[0];
    if (strategy === "consensus") assert.deepEqual({ ...item }, { for: 2, against: 0 });
    else assert.deepEqual(Array.from(item, r => r.score), [9, 4]);
  }
});

test("invalid plans are rejected before creating a draft", async t => {
  assert.throws(() => planWorkflow("  "), /task/);
  assert.throws(() => planWorkflow("test", "automatic"), /strategy/);
  assert.throws(() => planWorkflow("test", undefined, ["a", ""]), /items/);
  const { call } = fixture(t);
  assert.equal((await call("workflow_plan", { task: "task", sandbox: "danger-full-access" })).isError, true);
  for (const max_verification_rounds of [0, 3, 1.5, "2", null]) {
    const r = await call("workflow_plan", { task: "task", max_verification_rounds });
    assert.equal(r.isError, true);
    assert.match(r.text, /max_verification_rounds/);
  }
});
