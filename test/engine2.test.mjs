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
