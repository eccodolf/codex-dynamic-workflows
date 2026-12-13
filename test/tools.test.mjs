import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { Store } from "../dist/store.js";
import { TOOLS, callTool } from "../dist/tools.js";
import { setupStub, makeWorkspace, stubLogPath, waitFor, workflowFixture } from "./helpers.mjs";

let ws;
let ctx;

before(() => {
  ws = makeWorkspace("wf-tools");
  setupStub(path.join(ws, ".stub"));
  process.env.WF_STUB_LOG = stubLogPath(ws);
  ctx = { engine: new Engine(ws), store: new Store(ws) };
});

after(() => {
  delete process.env.WF_STUB_LOG;
  try {
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // a stub child may still hold the dir on Windows; the OS temp cleaner will take it
  }
});

const call = (name, args) => callTool(ctx, name, args);
const parse = (r) => JSON.parse(r.text);
const apply = async (name, args) => {
  const draft = parse(await call(name, args));
  assert.equal(draft.prepared, true);
  return call(name, { ...args, confirmation: draft.confirmation });
};

test("the tool surface is complete", () => {
  const names = TOOLS.map((t) => t.name);
  assert.deepEqual(names, [
    "workflow_plan",
    "workflow_create",
    "workflow_preferences",
    "workflow_draft",
    "workflow_configure_draft",
    "workflow_allow_session",
    "workflow_start",
    "workflow_status",
    "workflow_view",
    "workflow_wait",
    "workflow_pause",
    "workflow_stop",
    "workflow_resume",
    "workflow_rerun",
    "workflow_apply",
    "workflow_retune",
    "workflow_amend",
    "workflow_fill_hole",
    "workflow_answer_question",
    "workflow_eval_snippet",
    "workflow_save",
    "workflow_schedule_saved",
    "workflow_list_schedules",
    "workflow_disable_schedule",
    "workflow_list_saved",
    "workflow_get_saved",
    "workflow_move_saved",
    "workflow_delete_saved",
    "workflow_import_saved",
    "workflow_export_saved",
    "workflow_list_models",
    "workflow_list_runs",
  ]);
});

test("workflow_apply requires a run, with a separate confirmation for that run", async () => {
  const { properties, required, additionalProperties } = TOOLS.find(t => t.name === "workflow_apply").inputSchema;
  assert.deepEqual(required, ["run_id"]);
  assert.equal(properties.confirmation.type, "string");
  assert.equal(additionalProperties, false);
  const draft = parse(await call("workflow_create", { script: workflowFixture("return 1;") }));
  const result = await call("workflow_apply", { run_id: draft.run_id, confirmation: draft.confirmation });
  assert.equal(result.isError, true);
  assert.match(result.text, /worktree|completed/i);
});

test("workflow_plan exposes an optional one- or two-round verification limit", () => {
  const { properties, required } = TOOLS.find(t => t.name === "workflow_plan").inputSchema;
  assert.equal(properties.max_verification_rounds.type, "integer");
  assert.deepEqual(properties.max_verification_rounds.enum, [1, 2]);
  assert.ok(!required.includes("max_verification_rounds"));
});

test("workflow_create compiles, prepares and reports the summary for confirmation", async () => {
  const r = parse(
    await call("workflow_create", {
      name: "review",
      script: workflowFixture(`
phase("Review");
const v = await agent("rev").ask("review it");
return v;
`),
    }),
  );
  assert.equal(r.compiled, true);
  assert.equal(r.status, "awaiting_confirmation");
  assert.deepEqual(r.summary.phases, ["Review"]);
  assert.match(r.next, /approval/);
  assert.ok(fs.existsSync(r.draftPath));
});

test("workflow_create returns diagnostics and a draft path on a broken script", async () => {
  const r = parse(await call("workflow_create", { name: "bad", script: workflowFixture(`const t = Date.now();`) }));
  assert.equal(r.compiled, false);
  assert.match(r.diagnostics, /error/);
  assert.ok(r.draftPath.endsWith(".ts"));
  assert.match(r.hint, /Edit that file/);
});

test("workflow_create requires exactly one source", async () => {
  const r = await call("workflow_create", { name: "x", script: workflowFixture("return 1;"), path: "wf.ts" });
  assert.equal(r.isError, true);
  assert.match(r.text, /exactly one of script \/ path \/ saved/);
});

test("workflow_create from a saved workflow validates args", async () => {
  ctx.store.save({
    name: "saved-flow",
    description: "saved",
    script: workflowFixture(`phase("Go");\nconst v = await agent("s").ask("pr " + args.pr);\nreturn v;`),
    scope: "project",
    args: { pr: { type: "string", description: "PR id", required: true } },
  });
  const missing = await call("workflow_create", { saved: { name: "saved-flow" } });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /missing required argument/);
  const ok = parse(await call("workflow_create", { saved: { name: "saved-flow", args: { pr: "123" } } }));
  assert.equal(ok.compiled, true);
  assert.equal(ok.run_id.startsWith("wf-"), true);
});

test("workflow_create from a path file", async () => {
  const file = path.join(ws, "from-path.ts");
  fs.writeFileSync(file, workflowFixture(`return await agent("pf").ask("from path");`), "utf8");
  const r = parse(await call("workflow_create", { path: file }));
  assert.equal(r.compiled, true);
  assert.equal(r.summary.namedSubagents, 1);
});

test("start → wait loop → completed, then wait reports timedOut", async () => {
  const created = parse(
    await call("workflow_create", {
      name: "e2e",
      script: workflowFixture(`const v = await agent("e2e").ask("run me");\nreport({ v });\nreturn v;`),
    }),
  );
  const started = parse(await call("workflow_start", { run_id: created.run_id }));
  assert.equal(started.started, true);
  let snap;
  for (let i = 0; i < 40; i++) {
    snap = parse(await call("workflow_wait", { run_id: created.run_id, timeout_ms: 1000 }));
    if (snap.status === "completed") break;
  }
  assert.equal(snap.status, "completed");
  assert.match(snap.result, /ok: run me/);
  assert.equal(snap.reports.length, 1);
  // nothing further changes: the wait times out
  const quiet = parse(await call("workflow_wait", { run_id: created.run_id, timeout_ms: 1000 }));
  assert.equal(quiet.timedOut, true);
});

test("start refuses a run that is not awaiting confirmation", async () => {
  const created = parse(await call("workflow_create", { name: "dbl", script: workflowFixture(`return 1;`) }));
  const run = ctx.engine.getRun(created.run_id);
  run.meta.status = "completed";
  const r = await call("workflow_start", { run_id: created.run_id });
  assert.equal(r.isError, true);
  assert.match(r.text, /not awaiting confirmation/);
});

test("wait reports a change when a log entry arrives at the same run status", async () => {
  const run = ctx.engine.createRun({ name: "wait for log", script: workflowFixture("return 1;") });
  const waiting = call("workflow_wait", { run_id: run.id, timeout_ms: 1000 });
  await waitFor(() => run.events.listenerCount("change") > 0);
  run.logTail.push("new log line");
  run.notify();
  const snapshot = parse(await waiting);
  assert.equal(snapshot.status, "awaiting_confirmation");
  assert.deepEqual(snapshot.log, ["new log line"]);
  assert.equal(snapshot.timedOut, false);
});

test("stop and resume through the tool layer", async () => {
  const created = parse(
    await call("workflow_create", {
      name: "stopflow",
      script: workflowFixture(`await agent("h1").ask("hole-first");\nreturn await hole<string>("wait-here", "park");`),
    }),
  );
  await call("workflow_start", { run_id: created.run_id });
  let snap;
  for (let i = 0; i < 40; i++) {
    snap = parse(await call("workflow_wait", { run_id: created.run_id, timeout_ms: 1000 }));
    if (snap.status === "waiting_holes") break;
  }
  assert.equal(snap.status, "waiting_holes");
  const stopped = parse(await call("workflow_stop", { run_id: created.run_id, reason: "user asked" }));
  assert.equal(stopped.snapshot.status, "stopped");
  const resumed = parse(await call("workflow_resume", { run_id: created.run_id }));
  assert.equal(resumed.resumed, true);
});

test("fill_hole via script and via path", async () => {
  const created = parse(
    await call("workflow_create", {
      name: "holeflow",
      script: workflowFixture(`const one = await agent("hh").ask("hole step");\nreturn await hole<string>("fill me", "…");`),
    }),
  );
  await call("workflow_start", { run_id: created.run_id });
  let snap;
  for (let i = 0; i < 40; i++) {
    snap = parse(await call("workflow_wait", { run_id: created.run_id, timeout_ms: 1000 }));
    if (snap.status === "waiting_holes") break;
  }
  const bad = parse(await call("workflow_fill_hole", { run_id: created.run_id, hole: "fill me", script: `return nope;` }));
  assert.equal(bad.spliced, false);
  const fillFile = path.join(ws, "fill.ts");
  fs.writeFileSync(fillFile, `return "filled:" + one.slice(0, 3);`, "utf8");
  const good = parse(await apply("workflow_fill_hole", { run_id: created.run_id, hole: "fill me", path: fillFile }));
  assert.equal(good.spliced, true);
  for (let i = 0; i < 40; i++) {
    snap = parse(await call("workflow_wait", { run_id: created.run_id, timeout_ms: 1000 }));
    if (snap.status === "completed") break;
  }
  assert.equal(snap.status, "completed");
  assert.match(snap.result, /^filled:/);
  const unknown = await call("workflow_fill_hole", { run_id: created.run_id, hole: "nope", script: `return 1;` });
  assert.equal(unknown.isError, true);
});

test("answer_question resolves an escalation and rejects unknown ids", async () => {
  const created = parse(
    await call("workflow_create", {
      name: "qflow",
      script: workflowFixture(`const a = await agent("qq").ask("ESCALATE something");\nreturn a;`),
    }),
  );
  await call("workflow_start", { run_id: created.run_id });
  let snap;
  let qid;
  for (let i = 0; i < 40; i++) {
    snap = parse(await call("workflow_wait", { run_id: created.run_id, timeout_ms: 1000 }));
    if (snap.questions.length > 0) {
      qid = snap.questions[0].id;
      break;
    }
  }
  assert.ok(qid, "a question was escalated");
  const answered = parse(await call("workflow_answer_question", { question_id: qid, answer: "42" }));
  assert.equal(answered.answered, qid);
  for (let i = 0; i < 40; i++) {
    snap = parse(await call("workflow_wait", { run_id: created.run_id, timeout_ms: 1000 }));
    if (snap.status === "completed") break;
  }
  assert.equal(snap.result, "42");
  const unknown = await call("workflow_answer_question", { question_id: "dwfq-nope", answer: "x" });
  assert.equal(unknown.isError, true);
});

test("amend: unchanged script is refused, changed script creates a successor", async () => {
  const created = parse(
    await call("workflow_create", { name: "am", script: workflowFixture(`const v = await agent("am1").ask("amend me");\nreturn v;`) }),
  );
  await call("workflow_start", { run_id: created.run_id });
  let snap;
  for (let i = 0; i < 40; i++) {
    snap = parse(await call("workflow_wait", { run_id: created.run_id, timeout_ms: 1000 }));
    if (snap.status === "completed") break;
  }
  const unchanged = await call("workflow_amend", { run_id: created.run_id, script: workflowFixture(`const v = await agent("am1").ask("amend me");\nreturn v;`) });
  assert.equal(unchanged.isError, true);
  const broken = parse(await call("workflow_amend", { run_id: created.run_id, script: workflowFixture(`const x: string = 12345; return x;`) }));
  assert.equal(broken.compiled, false);
  const revised = parse(
    await apply("workflow_amend", { run_id: created.run_id, script: workflowFixture(`const v = await agent("am1").ask("amend me");\nlog("v2");\nreturn v;`) }),
  );
  assert.equal(revised.amended, true);
  assert.equal(revised.oldRun, created.run_id);
  for (let i = 0; i < 40; i++) {
    snap = parse(await call("workflow_wait", { run_id: revised.run_id, timeout_ms: 1000 }));
    if (snap.status === "completed") break;
  }
  assert.equal(snap.status, "completed");
  const old = parse(await call("workflow_status", { run_id: created.run_id }));
  assert.equal(old.status, "superseded");
  assert.equal(old.supersededBy, revised.run_id);
});

test("eval_snippet runs world reads synchronously and reports diagnostics", async () => {
  const ok = parse(
    await call("workflow_eval_snippet", {
      code: `const found = await files.glob("src/*.ts");\nlog("found", found.length);\nreturn found;`,
    }),
  );
  assert.equal(ok.compiled, true);
  assert.deepEqual(ok.result, ["src/a.ts", "src/b.ts"]);
  assert.match(ok.logs[0], /found 2/);

  const gate = parse(
    await call("workflow_eval_snippet", {
      allow_commands: true,
      code: `const r = await world.run("node", ["-e", "console.log('g'); process.exit(2)"]);\nreturn r.exitCode;`,
    }),
  );
  assert.equal(gate.result, 2);

  const bad = parse(await call("workflow_eval_snippet", { code: `await agent("x").ask("no agents here");` }));
  assert.equal(bad.compiled, false);

  const slow = await call("workflow_eval_snippet", {
    allow_commands: true,
    code: `await world.run("node", ["-e", "setTimeout(()=>{}, 3000)"], { timeoutMs: 60000 });\nreturn 1;`,
    timeout_ms: 500,
  });
  assert.equal(slow.isError, true);
  assert.match(slow.text, /timeout/);
});

test("workflow_save and workflow_list_saved", async () => {
  const saved = parse(
    await call("workflow_save", {
      name: "tester",
      description: "A test workflow",
      whenToUse: "when testing",
      scope: "project",
      script: workflowFixture(`return 1;`),
    }),
  );
  assert.equal(saved.saved.name, "tester");
  const listed = parse(await call("workflow_list_saved", {}));
  const found = listed.workflows.find((w) => w.name === "tester");
  assert.equal(found.description, "A test workflow");
  assert.equal(found.whenToUse, "when testing");
  const dup = await call("workflow_save", { name: "tester", description: "again", scope: "project", script: workflowFixture(`return 2;`) });
  assert.equal(dup.isError, true);
});

test("workflow_list_runs includes the runs these tests made", async () => {
  const r = parse(await call("workflow_list_runs", {}));
  assert.ok(r.runs.length >= 5);
  assert.ok(r.runs.every((x) => x.id.startsWith("wf-")));
});

test("unknown tools and missing run ids are errors", async () => {
  const unknown = await call("workflow_nope", {});
  assert.equal(unknown.isError, true);
  const missing = await call("workflow_status", { run_id: "wf-missing" });
  assert.equal(missing.isError, true);
  const noId = await call("workflow_status", {});
  assert.equal(noId.isError, true);
});

test("amend with a path file edits the run's own script in place", async () => {
  const created = parse(
    await call("workflow_create", { name: "amend-path", script: workflowFixture(`const v = await agent("ap").ask("original ask");\nreturn v;`) }),
  );
  await call("workflow_start", { run_id: created.run_id });
  let snap;
  for (let i = 0; i < 40; i++) {
    snap = parse(await call("workflow_wait", { run_id: created.run_id, timeout_ms: 1000 }));
    if (snap.status === "completed") break;
  }
  assert.equal(snap.status, "completed");
  const run = ctx.engine.getRun(created.run_id);
  // unchanged path file is refused
  fs.copyFileSync(run.meta.scriptPath, path.join(ws, "same.ts"));
  const same = await call("workflow_amend", { run_id: created.run_id, path: path.join(ws, "same.ts") });
  assert.equal(same.isError, true);
  assert.match(same.text, /script_unchanged/);
  // an edited copy amends
  const edited = path.join(ws, "edited.ts");
  fs.writeFileSync(edited, workflowFixture(`const v = await agent("ap").ask("original ask");\nlog("v2 stage");\nreturn v + "!";`), "utf8");
  const revised = parse(await apply("workflow_amend", { run_id: created.run_id, path: edited }));
  assert.equal(revised.amended, true);
  for (let i = 0; i < 40; i++) {
    snap = parse(await call("workflow_wait", { run_id: revised.run_id, timeout_ms: 1000 }));
    if (snap.status === "completed") break;
  }
  assert.equal(snap.status, "completed");
  assert.ok(snap.result.endsWith("!"));
  // amending with neither script nor path keeps the script (settings-only amend)
  const settings = parse(await apply("workflow_amend", { run_id: revised.run_id, name: "renamed" }));
  assert.equal(settings.amended, true);
  for (let i = 0; i < 40; i++) {
    snap = parse(await call("workflow_wait", { run_id: settings.run_id, timeout_ms: 1000 }));
    if (snap.status === "completed") break;
  }
  assert.equal(snap.status, "completed");
});

test("fill_hole without a body and eval_snippet input rules are errors", async () => {
  const created = parse(
    await call("workflow_create", { name: "errs", script: workflowFixture(`return 1;`) }),
  );
  const noBody = await call("workflow_fill_hole", { run_id: created.run_id, hole: "x" });
  assert.equal(noBody.isError, true);
  assert.match(noBody.text, /script or path/);
  const both = await call("workflow_eval_snippet", { code: "return 1;", path: "x.ts" });
  assert.equal(both.isError, true);
  assert.match(both.text, /exactly one of code \/ path/);
  const snippetFile = path.join(ws, "snip.ts");
  fs.writeFileSync(snippetFile, `return (await files.glob("src/*.ts")).length;`, "utf8");
  const viaPath = parse(await call("workflow_eval_snippet", { path: snippetFile }));
  assert.equal(viaPath.compiled, true);
  assert.equal(viaPath.result, 2);
  const missingFile = await call("workflow_eval_snippet", { path: path.join(ws, "nope.ts") });
  assert.equal(missingFile.isError, true);
});

test("saved workflows apply defaults while preserving explicit falsy values", async () => {
  ctx.store.save({
    name: "saved-defaults",
    description: "checks normalized arguments",
    scope: "project",
    args: {
      label: { type: "string", required: true, description: "Label", default: "fallback" },
      note: { type: "string", description: "Note", default: "note" },
      count: { type: "number", description: "Count", default: 42 },
      enabled: { type: "boolean", description: "Enabled", default: true },
      metadata: { type: "json", description: "Metadata", default: { source: "template" } },
    },
    script: workflowFixture("return args;"),
  });

  const created = parse(await call("workflow_create", {
    saved: { name: "saved-defaults", args: { note: "", count: 0, enabled: false } },
  }));
  assert.equal(created.compiled, true);
  await call("workflow_start", { run_id: created.run_id });
  await waitFor(() => ctx.engine.getRun(created.run_id).meta.status === "completed");
  const status = parse(await call("workflow_status", { run_id: created.run_id }));
  assert.deepEqual(status.result, {
    label: "fallback", note: "", count: 0, enabled: false, metadata: { source: "template" },
  });
});

test("amend distinguishes preserving, replacing and explicitly removing a token limit", async () => {
  const created = parse(await call("workflow_create", { name: "cap", script: workflowFixture("return 1;"), max_tokens: 200 }));
  assert.equal(created.compiled, true);
  await call("workflow_start", { run_id: created.run_id });
  const inherited = parse(await apply("workflow_amend", { run_id: created.run_id }));
  assert.equal(inherited.snapshot.budget.cap, 200);
  const replaced = parse(await apply("workflow_amend", { run_id: inherited.run_id, max_tokens: 300 }));
  assert.equal(replaced.snapshot.budget.cap, 300);
  const removed = parse(await apply("workflow_amend", { run_id: replaced.run_id, max_tokens: null }));
  assert.equal(removed.snapshot.budget, undefined);
});

test("amend previews effective changes and only then creates a successor", async () => {
  const created = parse(await call("workflow_create", {
    name: "amend-preview", script: workflowFixture('return await hole<number>("approval", "hold");'),
  }));
  await call("workflow_start", { run_id: created.run_id });
  await waitFor(() => ctx.engine.getRun(created.run_id).meta.status === "waiting_holes");
  const input = {
    run_id: created.run_id,
    script: workflowFixture('const check = await world.run("node", ["--version"]); return check.exitCode;'),
    sandbox: "read-only",
  };
  const draft = parse(await call("workflow_amend", input));
  assert.equal(draft.prepared, true);
  assert.match(draft.confirmation, /^[0-9a-f]{64}$/);
  assert.deepEqual(draft.changes.commands.added, ["node"]);
  assert.equal(draft.changes.settings.sandbox.to, "read-only");
  assert.match(draft.changes.diff, /world\.run/);
  assert.equal(ctx.engine.getRun(created.run_id).meta.status, "waiting_holes");

  const addedChange = await call("workflow_amend", { ...input, model: "another-model", confirmation: draft.confirmation });
  assert.equal(addedChange.isError, true);
  assert.match(addedChange.text, /confirmation.*match/i);
  assert.equal(ctx.engine.getRun(created.run_id).meta.status, "waiting_holes");

  const result = parse(await call("workflow_amend", { ...input, confirmation: draft.confirmation }));
  assert.equal(result.amended, true);
  assert.equal(ctx.engine.getRun(created.run_id).meta.supersededBy, result.run_id);
  const stale = await call("workflow_amend", { ...input, confirmation: draft.confirmation });
  assert.equal(stale.isError, true);
});

test("a hole fill previews its resulting script and waits for exact confirmation", async () => {
  const created = parse(await call("workflow_create", {
    name: "fill-preview", script: workflowFixture('return await hole<number>("approval", "hold");'),
  }));
  await call("workflow_start", { run_id: created.run_id });
  const run = ctx.engine.getRun(created.run_id);
  await waitFor(() => run.meta.status === "waiting_holes");
  const input = { run_id: run.id, hole: "approval", script: "return 42;" };
  const snapshot = fs.readFileSync(run.meta.scriptPath, "utf8");
  const draft = parse(await call("workflow_fill_hole", input));
  assert.equal(draft.prepared, true);
  assert.match(draft.changes.diff, /return 42/);
  assert.equal(fs.readFileSync(run.meta.scriptPath, "utf8"), snapshot);
  assert.equal(run.meta.status, "waiting_holes");
  const updated = parse(await call("workflow_fill_hole", { ...input, confirmation: draft.confirmation }));
  assert.equal(updated.spliced, true);
  await waitFor(() => run.meta.status === "completed");
  assert.equal(run.snapshot().result, 42);
});
