import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { Store } from "../dist/store.js";
import { callTool } from "../dist/tools.js";
import { makeWorkspace, readStubCalls, setupStub, stubLogPath, waitFor, workflowFixture } from "./helpers.mjs";

const APP_SERVER = String.raw`
if (args[0] === "app-server") {
  if (JSON.stringify(args) !== JSON.stringify(["app-server", "--listen", "stdio://"])) {
    throw new Error("Unexpected quota probe arguments");
  }
  const { createInterface } = await import("node:readline");
  const lines = createInterface({ input: process.stdin });
  const expected = ["initialize", "initialized", "account/rateLimits/read"];
  let position = 0;
  for await (const line of lines) {
    const request = JSON.parse(line);
    if (request.method !== expected[position++]) throw new Error("Unexpected quota probe handshake: " + request.method);
    fs.appendFileSync(process.env.WF_QUOTA_PROBE_LOG, JSON.stringify(request) + "\n");
    if (request.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { userAgent: "stub/0.173.0" } }) + "\n");
    } else if (request.method === "account/rateLimits/read") {
      const release = process.env.WF_QUOTA_PROBE_RELEASE;
      while (release && !fs.existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 10));
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: JSON.parse(process.env.WF_QUOTA_RATE_LIMITS) }) + "\n");
      break;
    }
  }
  lines.close();
  process.stdin.pause();
} else
`;

const FAILURE = String.raw`
const quotaOnce = stdin.includes("FIXTURE_QUOTA_ONCE") &&
  fs.readFileSync(logFile, "utf8").split("\n").filter((line) => line.includes("FIXTURE_QUOTA_ONCE")).length === 1;
const failure = quotaOnce || stdin.includes("FIXTURE_QUOTA_ALWAYS") || stdin.includes("FIXTURE_QUOTA_BUDGET")
  ? "You\u2019ve hit your usage limit." : stdin.includes("FIXTURE_GENERIC_429") ? "HTTP 429: rate limit exceeded" : undefined;
if (failure) {
  if (stdin.includes("FIXTURE_QUOTA_BUDGET")) {
    const usage = { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 234 };
    process.stdout.write(JSON.stringify({ type: "turn.completed", usage }) + "\n");
  }
  process.stdout.write(JSON.stringify({ type: "turn.failed", error: { message: failure } }) + "\n");
  process.exitCode = 1;
} else {
`;

function fixture(t) {
  const workspace = makeWorkspace("wf-quota-resume");
  const savedEnv = new Map(["CODEX_BIN", "CODEX_WF_MODE", "WF_STUB_LOG", "WF_QUOTA_PROBE_LOG", "WF_QUOTA_RATE_LIMITS", "WF_QUOTA_PROBE_RELEASE"]
    .map((key) => [key, process.env[key]]));
  const engines = [];
  t.after(async () => {
    for (const engine of engines) {
      for (const run of engine.runs.values()) {
        if (run.isLive()) {
          run.stop("quota test cleanup");
          await waitFor(() => !run.isLive());
        }
        run.journal.close();
      }
    }
    for (const [key, previous] of savedEnv) {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    const root = fs.realpathSync(workspace);
    assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(root), /^wf-quota-resume-/);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const binDir = path.join(workspace, "stub");
  setupStub(binDir);
  const executable = path.join(binDir, "codex-stub.mjs");
  const source = fs.readFileSync(executable, "utf8");
  const version = 'if (args.includes("--version"))';
  const normalTurn = "const sleep = (ms) => new Promise((r) => setTimeout(r, ms));";
  assert.ok(source.includes(version) && source.includes(normalTurn));
  fs.writeFileSync(executable, source.replace(version, APP_SERVER + version)
    .replace(normalTurn, FAILURE + normalTurn) + "\n}\n");
  process.env.CODEX_WF_MODE = "explicit";
  process.env.WF_STUB_LOG = stubLogPath(workspace);
  process.env.WF_QUOTA_PROBE_LOG = path.join(workspace, "quota-probes.jsonl");
  delete process.env.WF_QUOTA_PROBE_RELEASE;

  const nowSeconds = Math.floor(Date.now() / 1000);
  const resetsAt = nowSeconds + 3600;
  const codex = {
    limitId: "codex", limitName: "Codex", credits: null, planType: null,
    primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: nowSeconds + 1800 },
    secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt },
  };
  let response;
  const rateLimits = (limits) => {
    response = { accountId: "fixture-account", ordinaryUsageAllowed: false, ...limits };
    process.env.WF_QUOTA_RATE_LIMITS = JSON.stringify(response);
  };
  const setAccount = (accountId, ordinaryUsageAllowed) => rateLimits({ ...response, accountId, ordinaryUsageAllowed });
  rateLimits({
    rateLimits: codex,
    rateLimitsByLimitId: {
      codex,
      unrelated: { limitId: "unrelated", primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: nowSeconds + 7200 } },
    },
  });
  const engine = (autoResumeQuota = true) => {
    const value = new Engine(workspace, { autoResumeQuota });
    engines.push(value);
    return value;
  };
  const makeRun = (owner, marker, options = {}) => owner.createRun({
    name: marker, script: workflowFixture('return await agent("quota").ask(' + JSON.stringify(marker) + ');'),
    sandbox: "read-only", worldCommands: "deny", ...options,
  });
  const calls = (marker) => readStubCalls(workspace).filter(({ prompt }) => prompt.includes(marker));
  const probes = () => fs.existsSync(process.env.WF_QUOTA_PROBE_LOG)
    ? fs.readFileSync(process.env.WF_QUOTA_PROBE_LOG, "utf8").trim().split("\n").map((line) => JSON.parse(line).method)
    : [];
  const holdProbe = () => {
    const release = path.join(workspace, "release-quota-probe");
    process.env.WF_QUOTA_PROBE_RELEASE = release;
    return () => fs.writeFileSync(release, "");
  };
  return { workspace, engine, makeRun, calls, probes, holdProbe, rateLimits, setAccount, dueAt: resetsAt * 1000 + 60_000 };
}

test("a due quota run is restored and claimed exactly once with its settled prefix replayed", async (t) => {
  const f = fixture(t);
  const run = f.makeRun(f.engine(), "FIXTURE_QUOTA_ONCE", {
    maxTokens: 5000,
    script: workflowFixture(`
const prefix = await agent("first").ask("quota-fixture-settled-prefix");
const result = await agent("last").ask("FIXTURE_QUOTA_ONCE");
return { prefix, result };
`),
  });
  await run.startExecution();
  assert.equal(run.meta.status, "stopped");
  assert.equal(run.meta.stopReason, "model_quota");
  assert.equal(run.meta.quotaResumeAt, f.dueAt);
  assert.deepEqual(f.probes(), ["initialize", "initialized", "account/rateLimits/read"]);
  assert.equal(run.spentTokens(), 1234);

  const first = f.engine();
  const second = f.engine();
  assert.equal(first.getRun(run.id).meta.quotaResumeAt, f.dueAt);
  assert.deepEqual(await first.resumeDueQuotaRuns(f.dueAt - 1), []);
  assert.equal(f.probes().length, 3);
  assert.equal(f.calls("FIXTURE_QUOTA_ONCE").length, 1);
  f.setAccount("fixture-account", true);
  const claimed = await Promise.all([first.resumeDueQuotaRuns(f.dueAt), second.resumeDueQuotaRuns(f.dueAt)]);
  assert.deepEqual(claimed.flat(), [run.id]);
  const resumed = (claimed[0].length ? first : second).getRun(run.id);
  await waitFor(() => !resumed.isLive());
  assert.equal(resumed.meta.status, "completed");
  assert.equal(resumed.meta.quotaAutoResumes, 1);
  assert.equal(resumed.meta.quotaResumeAt, undefined);
  assert.deepEqual(resumed.snapshot().result, {
    prefix: "ok: quota-fixture-settled-prefix", result: "ok: FIXTURE_QUOTA_ONCE",
  });
  assert.equal(resumed.spentTokens(), 2468);
  assert.equal(resumed.replayedAsks, 1);
  assert.equal(f.calls("quota-fixture-settled-prefix").length, 1);
  assert.equal(f.calls("FIXTURE_QUOTA_ONCE").length, 2);
});

test("an unresolved writable attempt blocks even an already scheduled quota resume", async (t) => {
  const f = fixture(t);
  const run = f.makeRun(f.engine(), "FIXTURE_QUOTA_ONCE");
  await run.startExecution();
  assert.equal(run.meta.quotaResumeAt, f.dueAt);
  run.journal.append({ k: "ask_started", key: "write", askId: "writer", attempt: 1, executionId: "old" });
  f.setAccount("fixture-account", true);
  assert.deepEqual(await f.engine().resumeDueQuotaRuns(f.dueAt), []);
  assert.equal(f.calls("FIXTURE_QUOTA_ONCE").length, 1);
  assert.equal(f.probes().length, 3);
});

test("a paused quota timer survives a restart and only resumes on request", async t => {
  const f = fixture(t);
  const run = f.makeRun(f.engine(), "FIXTURE_QUOTA_ONCE");
  await run.startExecution();
  assert.equal(run.meta.quotaResumeAt, f.dueAt);
  run.pause();
  f.setAccount("fixture-account", true);
  const restored = f.engine();
  assert.deepEqual(await restored.resumeDueQuotaRuns(f.dueAt), []);
  assert.equal(f.probes().length, 3);
  const current = restored.getRun(run.id);
  assert.equal(current.meta.pauseState, "paused");
  current.resume();
  await waitFor(() => !current.isLive());
  assert.equal(current.meta.status, "completed");
  assert.equal(current.meta.pauseState, undefined);
  assert.equal(current.meta.quotaAutoResumes, undefined);
  assert.equal(f.calls("FIXTURE_QUOTA_ONCE").length, 2);
});

test("explicit stop cancels a quota resume that was already scheduled", async (t) => {
  const f = fixture(t);
  const run = f.makeRun(f.engine(), "FIXTURE_QUOTA_ALWAYS");
  await run.startExecution();
  assert.equal(run.meta.quotaResumeAt, f.dueAt);
  f.setAccount("fixture-account", true);
  const releaseProbe = f.holdProbe();
  const observer = f.engine();
  let probeFinished = false;
  const checking = Promise.resolve(observer.resumeDueQuotaRuns(f.dueAt)).finally(() => { probeFinished = true; });
  const reads = () => f.probes().filter((method) => method === "account/rateLimits/read").length;
  let claimed;
  try {
    await waitFor(() => reads() > 1 || probeFinished);
    assert.equal(reads(), 2, "a due run must recheck the account before claiming execution");
    f.engine().getRun(run.id).stop("explicit stop");
  } finally {
    releaseProbe();
    claimed = await checking;
  }
  assert.deepEqual(claimed, []);

  const restored = f.engine();
  assert.equal(restored.getRun(run.id).meta.quotaResumeAt, undefined);
  assert.deepEqual(await restored.resumeDueQuotaRuns(f.dueAt), []);
  assert.equal(f.calls("FIXTURE_QUOTA_ALWAYS").length, 1);
});

test("repeated quota stops allow only one automatic attempt across restarts", async (t) => {
  const f = fixture(t);
  const run = f.makeRun(f.engine(), "FIXTURE_QUOTA_ALWAYS");
  await run.startExecution();
  assert.equal(run.meta.quotaResumeAt, f.dueAt);
  f.setAccount("fixture-account", true);
  const restored = f.engine();
  assert.deepEqual(await restored.resumeDueQuotaRuns(f.dueAt), [run.id]);
  const resumed = restored.getRun(run.id);
  await waitFor(() => !resumed.isLive());
  assert.equal(resumed.meta.status, "stopped");
  assert.equal(resumed.meta.stopReason, "model_quota");
  assert.equal(resumed.meta.quotaAutoResumes, 1);
  assert.equal(resumed.meta.quotaResumeAt, undefined);
  assert.deepEqual(await f.engine().resumeDueQuotaRuns(f.dueAt + 3_600_000), []);
  assert.equal(f.calls("FIXTURE_QUOTA_ALWAYS").length, 2);
});

test("quota recovery requires opt-in, read-only work, disabled world commands and the canonical failure", async (t) => {
  const f = fixture(t);
  const optedIn = f.engine();
  const candidates = [
    f.makeRun(f.engine(false), "FIXTURE_QUOTA_ALWAYS"),
    f.makeRun(optedIn, "FIXTURE_QUOTA_ALWAYS", { sandbox: "workspace-write" }),
    f.makeRun(optedIn, "FIXTURE_QUOTA_ALWAYS", { worldCommands: "allow" }),
    f.makeRun(optedIn, "FIXTURE_GENERIC_429"),
  ];
  for (const run of candidates) {
    await run.startExecution();
    assert.equal(run.meta.stopReason, "model_quota");
    assert.equal(run.meta.quotaResumeAt, undefined);
  }
  assert.deepEqual(f.probes(), []);
  assert.deepEqual(await f.engine().resumeDueQuotaRuns(f.dueAt), []);
});

test("a quota failure with an exhausted token budget cannot dispatch again", async (t) => {
  const f = fixture(t);
  const run = f.makeRun(f.engine(), "FIXTURE_QUOTA_BUDGET", { maxTokens: 1234 });
  await run.startExecution();
  assert.equal(run.meta.status, "stopped");
  assert.equal(run.spentTokens(), 1234);
  const restored = f.engine();
  assert.deepEqual(await restored.resumeDueQuotaRuns(f.dueAt), []);
  assert.equal(f.calls("FIXTURE_QUOTA_BUDGET").length, 1);
});

test("a manual workflow_stop during quota verification leaves no automatic retry", async (t) => {
  const f = fixture(t);
  const releaseProbe = f.holdProbe();
  const owner = f.engine();
  const run = f.makeRun(owner, "FIXTURE_QUOTA_ALWAYS");
  const execution = run.startExecution();
  try {
    await waitFor(() => f.probes().includes("account/rateLimits/read") || !run.isLive());
    assert.ok(f.probes().includes("account/rateLimits/read"), "the quota request must be pending before the stop");
    const stopped = await callTool({ engine: owner, store: new Store(f.workspace) }, "workflow_stop", {
      run_id: run.id, reason: "operator stopped during quota verification",
    });
    assert.equal(stopped.isError, undefined, stopped.text);
  } finally {
    releaseProbe();
    await execution;
  }

  const restored = f.engine();
  const recovered = restored.getRun(run.id);
  assert.equal(recovered.meta.status, "stopped");
  assert.equal(recovered.meta.stopReason, "operator stopped during quota verification");
  assert.equal(recovered.meta.quotaResumeAt, undefined);
  assert.deepEqual(await restored.resumeDueQuotaRuns(f.dueAt), []);
  assert.equal(f.calls("FIXTURE_QUOTA_ALWAYS").length, 1);
});

test("an exhausted Codex window without resetsAt leaves the quota stop manual", async (t) => {
  const f = fixture(t);
  const codex = {
    limitId: "codex", limitName: "Codex", credits: null, planType: null,
    primary: { usedPercent: 100, windowDurationMins: 300 }, secondary: null,
  };
  f.rateLimits({ rateLimits: codex, rateLimitsByLimitId: { codex } });
  const run = f.makeRun(f.engine(), "FIXTURE_QUOTA_ALWAYS");
  await run.startExecution();
  assert.equal(run.meta.status, "stopped");
  assert.equal(run.meta.stopReason, "model_quota");
  assert.deepEqual(f.probes(), ["initialize", "initialized", "account/rateLimits/read"]);
  assert.equal(run.meta.quotaResumeAt, undefined);
  assert.deepEqual(await f.engine().resumeDueQuotaRuns(f.dueAt), []);
  assert.equal(f.calls("FIXTURE_QUOTA_ALWAYS").length, 1);
});

test("a due quota run waits for ordinary usage on the same account", async (t) => {
  const f = fixture(t);
  const run = f.makeRun(f.engine(), "FIXTURE_QUOTA_ONCE");
  await run.startExecution();
  assert.equal(run.meta.quotaResumeAt, f.dueAt);
  const restored = f.engine();

  for (const [accountId, ordinaryUsageAllowed] of [
    ["different-account", true],
    ["fixture-account", false],
    ["fixture-account", undefined],
    ["fixture-account", null],
    [undefined, true],
    [null, true],
  ]) {
    f.setAccount(accountId, ordinaryUsageAllowed);
    assert.deepEqual(await restored.resumeDueQuotaRuns(f.dueAt), [], JSON.stringify({ accountId, ordinaryUsageAllowed }));
    const current = restored.getRun(run.id);
    assert.equal(current.meta.status, "stopped");
    assert.equal(current.meta.quotaAutoResumes ?? 0, 0);
    assert.equal(current.meta.quotaResumeAt, f.dueAt);
    assert.equal(f.calls("FIXTURE_QUOTA_ONCE").length, 1);
  }

  f.setAccount("fixture-account", true);
  assert.deepEqual(await restored.resumeDueQuotaRuns(f.dueAt), [run.id]);
  const resumed = restored.getRun(run.id);
  await waitFor(() => !resumed.isLive());
  assert.equal(resumed.meta.status, "completed");
  assert.equal(resumed.meta.quotaAutoResumes, 1);
  assert.equal(f.calls("FIXTURE_QUOTA_ONCE").length, 2);
});
