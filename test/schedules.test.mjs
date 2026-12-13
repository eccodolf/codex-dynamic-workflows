import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { rpcClient, rpcBody } from "./rpc.mjs";
import { setupStub, waitFor, workflowFixture } from "./helpers.mjs";
import { Engine } from "../dist/engine.js";
import { ScheduleStore } from "../dist/schedules.js";
import { Store } from "../dist/store.js";
import { callTool } from "../dist/tools.js";

const entry = process.env.WF_TEST_ENTRY ?? fileURLToPath(new URL("../dist/index.js", import.meta.url));

async function fixture(t) {
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, "wf-local-schedules-"));
  const workspace = path.join(root, "project");
  const data = path.join(root, "data");
  fs.mkdirSync(workspace);
  const env = {
    ...process.env,
    CODEX_HOME: path.join(root, "codex-home"),
    CODEX_WF_HOME: path.join(root, "library"),
    CODEX_WF_DATA_DIR: data,
    CODEX_WF_ROOT: workspace,
    CODEX_WF_MODE: "explicit",
    CODEX_BIN: path.join(root, "unavailable-cli"),
  };
  const clients = [];
  t.after(async () => {
    for (const client of clients) await client.close();
    const resolved = fs.realpathSync(root);
    assert.equal(path.dirname(resolved), temp);
    assert.match(path.basename(resolved), /^wf-local-schedules-/);
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const connect = async () => {
    const client = await rpcClient(entry, { cwd: workspace, env });
    clients.push(client);
    return client;
  };
  return { root, workspace, data, env, connect };
}

const select = ({ name, scope, id, revision }) => ({ name, scope, expected_id: id, expected_revision: revision });

test("a saved schedule requires exact approval and repeat confirmation is idempotent", async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const script = workflowFixture("return args.label;");
  const { saved } = rpcBody(await client.call("workflow_save", {
    workspace: f.workspace, name: "approval", description: "Scheduled label", scope: "project", script,
    args: { label: { type: "string", description: "Label", default: "approved" } },
  }));
  const schedule = { workspace: f.workspace, ...select(saved), start_at: "2099-01-01T00:00:00Z", every_minutes: 60 };

  const preview = rpcBody(await client.call("workflow_schedule_saved", schedule));
  assert.equal(preview.prepared, true);
  assert.equal(preview.schedule.workspace, fs.realpathSync(f.workspace));
  assert.equal(preview.schedule.scriptDigest, createHash("sha256").update(script).digest("hex"));
  assert.deepEqual(preview.schedule.args, { label: "approved" });
  assert.equal(preview.schedule.savedWorkflow.revision, saved.revision);
  assert.deepEqual(preview.schedule.permissions, { sandbox: "read-only", worldCommands: "deny" });
  assert.match(preview.confirmation, /^[a-f0-9]{64}$/);
  assert.deepEqual(rpcBody(await client.call("workflow_list_schedules", {})).schedules, []);
  assert.equal(fs.existsSync(path.join(f.data, "schedules")), false);

  const changed = await client.call("workflow_schedule_saved", {
    ...schedule, args: { label: "different" }, confirmation: preview.confirmation,
  });
  assert.equal(changed.isError, true);
  assert.match(changed.content[0].text, /confirmation/i);

  const approved = { ...schedule, confirmation: preview.confirmation };
  const first = rpcBody(await client.call("workflow_schedule_saved", approved)).schedule;
  const repeated = rpcBody(await client.call("workflow_schedule_saved", approved)).schedule;
  assert.equal(first.id, repeated.id);
  assert.equal(first.enabled, true);
  assert.equal(first.nextAt, "2099-01-01T00:00:00.000Z");
  const observer = await f.connect();
  assert.deepEqual(rpcBody(await observer.call("workflow_list_schedules", {})).schedules.map(({ id }) => id), [first.id]);
  assert.equal(fs.existsSync(path.join(f.data, "runs")), false);
});

async function cli(fixture, ...args) {
  const { stdout } = await promisify(execFile)(process.execPath, [entry, ...args], {
    cwd: fixture.workspace, env: fixture.env, encoding: "utf8", timeout: 15_000,
  });
  assert.ok(stdout.trim(), "The CLI command must report its outcome as JSON.");
  return JSON.parse(stdout);
}

function useStub(f) {
  const oldBin = process.env.CODEX_BIN;
  try {
    f.env.CODEX_BIN = setupStub(path.join(f.root, "stub"));
  } finally {
    if (oldBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = oldBin;
  }
  f.env.WF_STUB_LOG = path.join(f.root, "stub-requests.jsonl");
}

test("concurrent ticks run a pinned revision once and a lost cursor write does not repeat it", async (t) => {
  const f = await fixture(t);
  useStub(f);
  const client = await f.connect();
  const definition = {
    workspace: f.workspace, name: "due", description: "Scheduled label", scope: "project",
    script: workflowFixture('return { label: args.label, reply: await agent("scheduled").ask<string>("SLOW: scheduled") };'),
    args: { label: { type: "string", description: "Label", default: "pinned" } },
  };
  const { saved } = rpcBody(await client.call("workflow_save", definition));
  const start = new Date(Date.now() - 3 * 60_000).toISOString();
  const input = { workspace: f.workspace, ...select(saved), start_at: start, every_minutes: 60 };
  const preview = rpcBody(await client.call("workflow_schedule_saved", input));
  const { schedule } = rpcBody(await client.call("workflow_schedule_saved", { ...input, confirmation: preview.confirmation }));
  const { saved: updated } = rpcBody(await client.call("workflow_save", {
    ...definition, ...select(saved), overwrite: true, script: workflowFixture('return "updated";'),
  }));
  assert.ok(updated.revision > saved.revision);

  const ticks = await Promise.all([cli(f, "schedule", "tick"), cli(f, "schedule", "tick")]);
  const busy = { occurrences: [{ scheduleId: schedule.id, state: "busy" }] };
  // Both contenders can see each other's ownership marker and back off before either starts.
  if (ticks.every(tick => isDeepStrictEqual(tick, busy))) {
    assert.deepEqual((await cli(f, "list")).runs, []);
    ticks.push(await cli(f, "schedule", "tick"));
  }
  const { runs } = await cli(f, "list");
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, "completed");
  const started = ticks.filter(tick => !isDeepStrictEqual(tick, busy) && !isDeepStrictEqual(tick, { occurrences: [] }));
  assert.deepEqual(started, [{ occurrences: [{
    scheduleId: schedule.id, state: "started", dueAt: start, runId: runs[0].id, status: "completed",
  }] }]);
  assert.equal(runs[0].savedWorkflow.revision, saved.revision);
  assert.deepEqual((await cli(f, "export", runs[0].id)).result, { label: "pinned", reply: "ok: SLOW: scheduled" });
  const stub = () => fs.readFileSync(f.env.WF_STUB_LOG, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(stub().length, 1);
  assert.equal(stub()[0].cwd, fs.realpathSync(f.workspace));
  assert.equal(stub()[0].args[stub()[0].args.indexOf("--sandbox") + 1], "read-only");

  const stateFile = path.join(f.data, "schedules", schedule.id, "schedule.json");
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(state.nextAt, new Date(Date.parse(start) + 60 * 60_000).toISOString());
  fs.writeFileSync(stateFile, JSON.stringify({ ...state, nextAt: start }));
  const retry = await cli(f, "schedule", "tick");
  assert.deepEqual(retry.occurrences.map(({ state, runId }) => ({ state, runId })), [
    { state: "existing", runId: runs[0].id },
  ]);
  assert.equal(stub().length, 1);
  assert.deepEqual((await cli(f, "schedule", "tick")).occurrences, []);
});

test("a paused occurrence parked at a hole defers the next tick across restarts", async t => {
  const f = await fixture(t);
  const client = await f.connect();
  const { saved } = rpcBody(await client.call("workflow_save", {
    workspace: f.workspace, name: "pause", description: "Scheduled gate", scope: "project",
    script: workflowFixture('return await hole("gate", "hold");'),
  }));
  const input = {
    workspace: f.workspace, ...select(saved), start_at: "2099-01-01T00:00:00Z", every_minutes: 60,
  };
  const { confirmation } = rpcBody(await client.call("workflow_schedule_saved", input));
  rpcBody(await client.call("workflow_schedule_saved", { ...input, confirmation }));
  const engine = new Engine(f.workspace, { runsRoot: path.join(f.data, "runs") });
  const schedules = new ScheduleStore(engine);
  const now = Date.parse(input.start_at);
  const [first] = await schedules.tick(now);
  assert.equal(first.status, "waiting_holes");
  rpcBody(await client.call("workflow_pause", { run_id: first.runId }));
  assert.equal((await cli(f, "list")).runs[0].pauseState, "paused");
  const [later] = await schedules.tick(now + 3_600_000);
  assert.equal(later.state, "busy");
  assert.equal(later.runId, first.runId);
  assert.equal(engine.listRuns().length, 1);
  const successor = engine.amendRun(engine.getRun(first.runId), { name: "renamed gate" });
  await waitFor(() => successor.meta.status === "waiting_holes");
  assert.equal(successor.meta.pauseState, "paused");
  const [afterAmendment] = await schedules.tick(now + 3_600_000);
  assert.equal(afterAmendment.state, "busy");
  assert.equal(afterAmendment.runId, successor.id);
  assert.equal(engine.listRuns().length, 2);
  successor.meta.supersededBy = first.runId;
  successor.saveMeta();
  assert.match((await schedules.tick(now + 3_600_000))[0].error, /Circular amendment/);
});

test("disabling a schedule survives CLI restarts and prevents a due launch", async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const { saved } = rpcBody(await client.call("workflow_save", {
    workspace: f.workspace, name: "disable", description: "Disable before running", scope: "project", script: workflowFixture("return 1;"),
  }));
  const input = {
    workspace: f.workspace, ...select(saved), start_at: new Date(Date.now() - 3 * 60_000).toISOString(), every_minutes: 60,
  };
  const draft = rpcBody(await client.call("workflow_schedule_saved", input));
  const { schedule } = rpcBody(await client.call("workflow_schedule_saved", { ...input, confirmation: draft.confirmation }));

  const disabled = rpcBody(await client.call("workflow_disable_schedule", { schedule_id: schedule.id })).schedule;
  assert.equal(disabled.enabled, false);
  assert.equal((await cli(f, "schedule", "disable", schedule.id)).schedule.enabled, false);
  assert.deepEqual((await cli(f, "schedule", "list")).schedules.map(({ id, enabled }) => ({ id, enabled })), [
    { id: schedule.id, enabled: false },
  ]);
  assert.deepEqual((await cli(f, "schedule", "tick")).occurrences, []);
  assert.equal(fs.existsSync(path.join(f.data, "runs")), false);
});

test("an unattended tick stops for a question and the journal preserves it for interactive resume", async (t) => {
  const f = await fixture(t);
  useStub(f);
  const client = await f.connect();
  const { saved } = rpcBody(await client.call("workflow_save", {
    workspace: f.workspace, name: "question", description: "Escalate from a schedule", scope: "project",
    script: workflowFixture('return await agent("review").ask("ESCALATE from a scheduled review");'),
  }));
  const input = {
    workspace: f.workspace, ...select(saved), start_at: new Date(Date.now() - 3 * 60_000).toISOString(), every_minutes: 60,
  };
  const draft = rpcBody(await client.call("workflow_schedule_saved", input));
  rpcBody(await client.call("workflow_schedule_saved", { ...input, confirmation: draft.confirmation }));

  const { occurrences } = await cli(f, "schedule", "tick");
  assert.equal(occurrences.length, 1);
  assert.equal(occurrences[0].status, "stopped");
  const runId = occurrences[0].runId;
  assert.match((await cli(f, "status", runId)).stopReason, /requires user input/i);
  const journal = fs.readFileSync(path.join(f.data, "runs", runId, "journal.jsonl"), "utf8").trim().split("\n");
  const question = journal.map((line) => JSON.parse(line)).find(({ k }) => k === "question");
  assert.match(question.question, /Threshold/);
  let { snapshot } = rpcBody(await client.call("workflow_resume", { run_id: runId }));
  try {
    for (let attempt = 0; attempt < 5 && !snapshot.questions.length; attempt++) {
      snapshot = rpcBody(await client.call("workflow_wait", { run_id: runId, timeout_ms: 1000 }));
    }
    assert.equal(snapshot.questions[0]?.id, question.id);
    assert.equal(fs.readFileSync(f.env.WF_STUB_LOG, "utf8").trim().split("\n").length, 1);
  } finally {
    rpcBody(await client.call("workflow_stop", { run_id: runId }));
  }
});

test("a reserved draft recovers only if it matches the approved schedule", async (t) => {
  const f = await fixture(t);
  const runsRoot = path.join(f.data, "runs");
  const engine = new Engine(f.workspace, { runsRoot });
  const reader = new Engine(f.workspace, { runsRoot });
  const catalog = new Store(f.workspace);
  const context = { engine, store: catalog };
  const call = (name, args) => callTool(context, name, args);
  const invoke = async (name, args) => {
    const response = await call(name, args);
    assert.equal(response.isError, undefined, response.text);
    return JSON.parse(response.text);
  };
  const script = workflowFixture("return args.value;");
  const saved = catalog.save({
    name: "reserved", scope: "project", description: "Validate a recovered draft", script,
    args: { value: { type: "string", description: "Approved value", default: "approved" } },
  });
  const start = "2099-01-01T00:00:00.000Z";
  const input = {
    workspace: f.workspace, ...select(saved), start_at: start, every_minutes: 60, model: "test-model", max_tokens: 5000,
  };
  const { schedule: preview, confirmation } = await invoke("workflow_schedule_saved", input);
  for (const [changes, diagnostic] of [
    [{ start_at: "2099-02-31T00:00:00Z" }, /valid UTC/],
    [{ start_at: "2099-01-01" }, /UTC timestamp/],
    [{ every_minutes: 0 }, /every_minutes/],
    [{ max_tokens: -1 }, /max_tokens/],
    [{ model: " " }, /model/],
    [{ args: [] }, /args must be an object/],
    [{ args: { value: "different" }, confirmation }, /confirmation/],
  ]) {
    const response = await call("workflow_schedule_saved", { ...input, ...changes });
    assert.equal(response.isError, true);
    assert.match(response.text, diagnostic);
  }
  const { schedule } = await invoke("workflow_schedule_saved", { ...input, confirmation });
  assert.equal((await invoke("workflow_list_schedules", {})).schedules.length, 1);
  const digest = createHash("sha256").update(JSON.stringify([schedule.id, start])).digest("hex").slice(0, 32);
  const id = "wf-scheduled-" + digest;
  const opts = {
    id, name: saved.name, script, args: { value: "drift" }, savedWorkflow: preview.savedWorkflow,
    workspace: preview.workspace, model: preview.model, sandbox: "read-only", worldCommands: "deny",
    maxConcurrency: 1, maxTokens: preview.maxTokens,
  };
  const pending = engine.createRun(opts);
  try {
    assert.throws(() => engine.createRun(opts), /already exists/);
    const store = new ScheduleStore(reader);
    const now = Date.parse(start);
    assert.match((await store.tick(now))[0].error, /differs from the approved schedule/);
    assert.equal(store.list()[0].nextAt, start);
    pending.meta.args = preview.args;
    pending.saveMeta();
    const [recovered] = await store.tick(now);
    assert.deepEqual({ state: recovered.state, status: recovered.status, runId: recovered.runId }, {
      state: "started", status: "completed", runId: id,
    });
    assert.equal(reader.getRun(id).snapshot().result, "approved");
    const [later] = await store.tick(now + 4 * 3_600_000);
    assert.equal(later.state, "started");
    assert.equal(store.list()[0].nextAt, "2099-01-01T05:00:00.000Z");
    assert.equal(reader.listRuns().length, 2);
    assert.equal((await invoke("workflow_disable_schedule", { schedule_id: schedule.id })).schedule.enabled, false);
    assert.deepEqual(await store.tick(now + 5 * 3_600_000), []);
  } finally {
    for (const run of [...engine.runs.values(), ...reader.runs.values()]) run.journal.close();
  }
});
