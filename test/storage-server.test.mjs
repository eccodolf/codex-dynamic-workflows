import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { setupStub, workflowFixture } from "./helpers.mjs";
import { rpcClient, rpcBody } from "./rpc.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-mcp-storage-"));
  const home = path.join(root, "codex-home"), project = path.join(root, "project");
  const namespace = path.join(home, "plugins", "cache", "owner", "codex-dynamic-workflows");
  fs.mkdirSync(project, { recursive: true }); fs.writeFileSync(path.join(project, "note.txt"), "caller project");
  const clients = [];
  t.after(async () => { for (const client of clients) await client.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  return {
    root, home, project, namespace,
    async client(version, options = {}) {
      const plugin = path.join(namespace, version);
      fs.mkdirSync(path.join(plugin, "dist"), { recursive: true });
      fs.copyFileSync(path.resolve("dist/index.js"), path.join(plugin, "dist", "index.js"));
      fs.cpSync(path.resolve("dist/tslib"), path.join(plugin, "dist", "tslib"), { recursive: true });
      const client = await rpcClient(path.join(plugin, "dist", "index.js"), { cwd: plugin, ...options, env: { CODEX_HOME: home, CODEX_WF_ROOT: "", CODEX_WF_DATA_DIR: "", ...options.env } });
      clients.push(client); return { ...client, plugin };
    },
  };
}

test("MCP rejects an unknown caller root and persists explicit-workspace runs across plugin versions", async (t) => {
  const f = fixture(t), first = await f.client("0.6.0");
  const rejected = await first.call("workflow_create", { script: workflowFixture("return 1;") });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /workspace|working directory/i);
  assert.equal(fs.existsSync(path.join(first.plugin, ".codex-workflow")), false);
  const created = rpcBody(await first.call("workflow_create", { workspace: f.project, script: workflowFixture('return await files.read("note.txt");') }));
  rpcBody(await first.call("workflow_start", { run_id: created.run_id }));
  let snapshot;
  for (let i = 0; i < 10; i++) {
    snapshot = rpcBody(await first.call("workflow_status", { run_id: created.run_id }));
    if (snapshot.status === "completed") break;
    await first.call("workflow_wait", { run_id: created.run_id, timeout_ms: 1000 });
  }
  assert.equal(snapshot.result, "caller project");
  assert.ok(snapshot.scriptPath.startsWith(path.join(f.home, "dynamic-workflows", "runs") + path.sep), snapshot.scriptPath);
  assert.equal(snapshot.workspace, f.project);
  await first.close();
  const next = await f.client("0.6.1");
  const restored = rpcBody(await next.call("workflow_status", { run_id: created.run_id }));
  assert.equal(restored.status, "completed"); assert.equal(restored.workspace, f.project); assert.equal(restored.readOnly, false);
  assert.ok(rpcBody(await next.call("workflow_list_runs")).runs.some((run) => run.id === created.run_id));
});

test("a running bundle keeps typed arrays after a plugin update removes its libraries", async (t) => {
  const f = fixture(t);
  const oldBin = process.env.CODEX_BIN;
  const bin = setupStub(path.join(f.root, "stub"));
  if (oldBin === undefined) delete process.env.CODEX_BIN;
  else process.env.CODEX_BIN = oldBin;
  const stub = path.join(f.root, "stub", "codex-stub.mjs");
  fs.writeFileSync(stub, fs.readFileSync(stub, "utf8").replace('{ approved: true, feedback: "looks fine" }', '{ options: ["a"], sources: [] }'));
  const client = await f.client("0.8.8", { env: { CODEX_BIN: bin } });
  const created = rpcBody(await client.call("workflow_create", {
    workspace: f.project,
    script: `
interface Research { options: string[]; sources: string[] }
const read = future(() => agent("reader").ask<Research>("read"));
const result = await read;
if (result) report(result);`,
  }));
  fs.renameSync(path.join(client.plugin, "dist", "tslib"), path.join(client.plugin, "old-libs"));
  const args = { run_id: created.run_id };
  rpcBody(await client.call("workflow_start", args));
  let snapshot;
  do {
    snapshot = rpcBody(await client.call("workflow_wait", { ...args, timeout_ms: 1000 }));
  } while (snapshot.status === "running");
  assert.equal(snapshot.status, "completed", JSON.stringify(snapshot.error));
  assert.deepEqual(snapshot.reports[0].item, { options: ["a"], sources: [] });
});

test("a bundle without TypeScript libraries rejects the draft before dispatch", async (t) => {
  const f = fixture(t);
  const entry = path.join(f.root, "index.mjs");
  fs.copyFileSync(path.resolve("dist/index.js"), entry);
  const client = await rpcClient(entry, { cwd: f.root, env: { CODEX_HOME: f.home } });
  try {
    const response = rpcBody(await client.call("workflow_create", {
      workspace: f.project,
      script: 'interface Research { options: string[] } if (args.read) report(await agent("reader").ask<Research>("read"));',
    }));
    assert.equal(response.compiled, false);
    assert.match(response.diagnostics, /lib\.es2023\.d\.ts|global type 'Array'/);
  } finally {
    await client.close();
  }
});

test("MCP startup resumes an overdue quota stop only when enabled", async (t) => {
  const f = fixture(t);
  const oldBin = process.env.CODEX_BIN;
  const codexBin = setupStub(path.join(f.root, "stub"));
  if (oldBin === undefined) delete process.env.CODEX_BIN;
  else process.env.CODEX_BIN = oldBin;
  const stubFile = path.join(f.root, "stub", "codex-stub.mjs");
  fs.writeFileSync(stubFile, fs.readFileSync(stubFile, "utf8").replace('if (args.includes("--version"))', String.raw`
if (args[0] === "app-server") {
  const { createInterface } = await import("node:readline");
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    const request = JSON.parse(line);
    if (request.method === "initialize") console.log(JSON.stringify({ id: request.id, result: { userAgent: "fixture" } }));
    if (request.method === "account/rateLimits/read") {
      console.log(JSON.stringify({ id: request.id, result: {
        accountId: "fixture-account", ordinaryUsageAllowed: true,
        rateLimits: { limitId: "codex", primary: { usedPercent: 0 } },
      } }));
      break;
    }
  }
  lines.close();
  process.stdin.pause();
} else if (args.includes("--version"))`));
  const first = await f.client("0.6.0", { env: { CODEX_WF_AUTO_RESUME_QUOTA: "0" } });
  const created = rpcBody(await first.call("workflow_create", {
    workspace: f.project,
    script: workflowFixture('return await agent("reviewer").ask("check");'),
    sandbox: "read-only",
    world_commands: "deny",
  }));
  const args = { run_id: created.run_id };
  await first.close();
  const file = path.join(f.home, "dynamic-workflows", "runs", created.run_id, "meta.json");
  const meta = JSON.parse(fs.readFileSync(file, "utf8"));
  // Persist the equivalent of a prior approved run stopped by the quota stub.
  fs.writeFileSync(file, JSON.stringify({
    ...meta, status: "stopped", startedAt: meta.createdAt, stopReason: "model_quota",
    modelFailure: { category: "quota", message: "You’ve hit your usage limit.", action: "Wait for quota to renew." },
    quotaResumeAt: Date.now() - 1000,
    quotaResumeContext: { home: f.home, accountHash: createHash("sha256").update("fixture-account").digest("hex") },
    codexRuntime: { command: codexBin, argsPrefix: [], launcher: codexBin, source: "override", version: "0.173.0", checkedAt: meta.createdAt },
  }));

  const env = { CODEX_BIN: codexBin, CODEX_WF_AUTO_RESUME_QUOTA: "1" };
  const off = await f.client("0.6.1", { env: { ...env, CODEX_WF_MODE: "off" } });
  assert.equal(rpcBody(await off.call("workflow_status", args)).status, "stopped");
  await off.close();

  const otherHome = await f.client("0.6.2", { env: {
    ...env, CODEX_WF_MODE: "explicit", CODEX_HOME: path.join(f.root, "other-home"),
    CODEX_WF_DATA_DIR: path.join(f.home, "dynamic-workflows"),
  } });
  assert.equal(rpcBody(await otherHome.call("workflow_status", args)).status, "stopped");
  await otherHome.close();

  const otherLauncher = await f.client("0.6.2", { env: {
    ...env, CODEX_WF_MODE: "explicit", CODEX_BIN: path.join(f.root, "missing-codex"),
  } });
  assert.equal(rpcBody(await otherLauncher.call("workflow_status", args)).status, "stopped");
  await otherLauncher.close();

  const restarted = await f.client("0.6.2", { env: { ...env, CODEX_WF_MODE: "explicit" } });
  let status = rpcBody(await restarted.call("workflow_status", args));
  const until = Date.now() + 10_000;
  while (status.status !== "completed" && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    status = rpcBody(await restarted.call("workflow_status", args));
  }
  assert.equal(status.status, "completed");
  assert.equal(status.id, created.run_id);
  assert.equal(status.result, "ok: check");
  assert.equal(status.quotaAutoResumes, 1);
  assert.equal(status.quotaResumeAt, undefined);
});

test("only the owning MCP process can change a running workflow, and recovery works after it exits", async (t) => {
  const f = fixture(t);
  const owner = await f.client("0.6.0");
  const observer = await f.client("0.6.1");
  const created = rpcBody(await owner.call("workflow_create", {
    workspace: f.project,
    script: workflowFixture('log("entered"); await new Promise<void>(() => {});'),
  }));
  const args = { run_id: created.run_id };
  assert.equal(rpcBody(await owner.call("workflow_start", args)).snapshot.monitor.owned, true);
  const observed = rpcBody(await observer.call("workflow_status", args));
  assert.equal(observed.status, "running");
  assert.equal(observed.monitor.owned, false);

  for (const [tool, extra] of [
    ["workflow_stop", {}],
    ["workflow_pause", {}],
    ["workflow_resume", {}],
    ["workflow_amend", { script: workflowFixture("return 2;") }],
  ]) {
    const result = await observer.call(tool, { ...args, ...extra });
    assert.equal(result.isError, true, `${tool} must reject another session's active run`);
    assert.match(result.content[0].text, /another MCP session/i);
  }
  assert.equal(rpcBody(await owner.call("workflow_status", args)).status, "running");
  assert.equal(rpcBody(await observer.call("workflow_list_runs", {})).runs.length, 1);

  assert.equal(rpcBody(await owner.call("workflow_pause", args)).snapshot.pauseState, "paused");
  await owner.close();
  assert.equal(rpcBody(await observer.call("workflow_status", args)).pauseState, "paused");
  const resumed = rpcBody(await observer.call("workflow_resume", args)).snapshot;
  assert.equal(resumed.monitor.owned, true);
  assert.equal(resumed.pauseState, undefined);
  rpcBody(await observer.call("workflow_stop", args));
  const ended = rpcBody(await observer.call("workflow_status", args));
  assert.equal(ended.status, "stopped");
  assert.equal(ended.log.filter((line) => /entered/.test(line)).length, 2);
});

test("workflow_wait detects a status transition written by another MCP process", async (t) => {
  const f = fixture(t);
  const owner = await f.client("0.7.0");
  const observer = await f.client("0.7.1");
  const { run_id } = rpcBody(await owner.call("workflow_create", {
    workspace: f.project,
    script: workflowFixture("await new Promise<void>(() => {});"),
  }));
  const args = { run_id };
  rpcBody(await owner.call("workflow_start", args));

  const waiting = observer.call("workflow_wait", { ...args, timeout_ms: 5000 });
  assert.equal(rpcBody(await observer.call("workflow_status", args)).status, "running");
  rpcBody(await owner.call("workflow_stop", args));
  const snapshot = rpcBody(await waiting);

  assert.equal(snapshot.status, "stopped");
  assert.equal(snapshot.timedOut, false);
});

test("a checkpoint question is visible to an observer and answerable by its owner", async (t) => {
  const f = fixture(t);
  const oldBin = process.env.CODEX_BIN;
  const codexBin = setupStub(path.join(f.root, "stub"));
  if (oldBin === undefined) delete process.env.CODEX_BIN;
  else process.env.CODEX_BIN = oldBin;
  const owner = await f.client("0.6.0", { env: { CODEX_BIN: codexBin } });
  const observer = await f.client("0.6.1");
  const created = rpcBody(await owner.call("workflow_create", {
    workspace: f.project,
    script: workflowFixture(`
await agent("reviewer").ask("ESCALATE from the owning session");
await new Promise<void>(() => {});
`),
  }));
  const args = { run_id: created.run_id };
  rpcBody(await owner.call("workflow_start", args));
  try {
    let owned = rpcBody(await owner.call("workflow_status", args));
    for (let attempt = 0; attempt < 8 && !owned.questions.length; attempt++) {
      owned = rpcBody(await owner.call("workflow_wait", { ...args, timeout_ms: 1000 }));
    }
    const [question] = owned.questions;
    assert.ok(question);
    assert.deepEqual(rpcBody(await observer.call("workflow_status", args)).questions, [question]);

    const watch = () => {
      const stdout = execFileSync(process.execPath, [
        path.join(observer.plugin, "dist", "index.js"), "watch", created.run_id, "--timeout-ms", "10",
      ], {
        cwd: observer.plugin, encoding: "utf8", timeout: 8000, stdio: "pipe",
        env: { ...process.env, CODEX_HOME: f.home, CODEX_WF_ROOT: "", CODEX_WF_DATA_DIR: "" },
      });
      return JSON.parse(stdout.split(/\r?\n/, 1)[0]);
    };
    const watching = watch();
    assert.equal(watching.execution, "other_session");
    assert.equal(watching.pendingQuestions, 1);

    const answer = { question_id: question.id, answer: "Use 94." };
    const rejected = await observer.call("workflow_answer_question", answer);
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /no pending question/i);
    const waiting = observer.call("workflow_wait", { ...args, timeout_ms: 5000 });
    assert.deepEqual(rpcBody(await observer.call("workflow_status", args)).questions, [question]);
    assert.equal(rpcBody(await owner.call("workflow_answer_question", answer)).answered, question.id);

    const after = rpcBody(await waiting);
    assert.equal(after.status, "running");
    assert.deepEqual(after.questions, []);
    assert.equal(after.timedOut, false);
    assert.equal(watch().pendingQuestions, 0);
  } finally {
    rpcBody(await owner.call("workflow_stop", args));
  }
});

test("an unhandled rejection fails its own workflow while a sibling keeps running", async (t) => {
  const f = fixture(t);
  const client = await f.client("0.6.0");
  const start = async (script) => {
    const draft = rpcBody(await client.call("workflow_create", { workspace: f.project, script: workflowFixture(script) }));
    const args = { run_id: draft.run_id };
    rpcBody(await client.call("workflow_start", args));
    return args;
  };
  const sibling = await start("await new Promise<void>(() => {});");
  const rejected = await start('Promise.reject(new Error("belongs to the rejected run")); await new Promise<void>(() => {});');

  const failure = rpcBody(await client.call("workflow_wait", { ...rejected, timeout_ms: 1000 }));
  assert.equal(failure.status, "errored");
  assert.equal(failure.error.name, "UnhandledRejection");
  assert.match(failure.error.message, /belongs to the rejected run/);
  assert.equal(rpcBody(await client.call("workflow_status", sibling)).status, "running");
  rpcBody(await client.call("workflow_stop", sibling));
});

test("an unsupported return value records a serializable failure across a restart", async (t) => {
  const f = fixture(t);
  const client = await f.client("0.6.0");
  const draft = rpcBody(await client.call("workflow_create", { workspace: f.project, script: workflowFixture("return 1n;") }));
  const args = { run_id: draft.run_id };
  rpcBody(await client.call("workflow_start", args));

  const local = rpcBody(await client.call("workflow_wait", { ...args, timeout_ms: 1000 }));
  assert.equal(local.status, "errored");
  assert.equal(local.error.name, "ResultNotSerializable");
  assert.match(local.error.message, /JSON/i);
  assert.equal(local.result, undefined);

  await client.close();
  const observer = await f.client("0.6.1");
  const restored = rpcBody(await observer.call("workflow_status", args));
  assert.equal(restored.status, "errored");
  assert.deepEqual(restored.error, local.error);
  assert.equal(restored.result, undefined);
});

test("selected and advertised caller projects expose their legacy history read-only", async (t) => {
  const f=fixture(t),id="wf-project-00000001",legacy=path.join(f.project,".codex-workflow","runs",id);
  fs.mkdirSync(legacy,{recursive:true});const scriptPath=path.join(legacy,"script.ts");
  fs.writeFileSync(scriptPath,"return 1;");
  const meta=JSON.stringify({id,name:"project-local legacy",status:"completed",createdAt:"2026-12-01T00:00:00.000Z",workspace:f.project,scriptPath,maxConcurrency:4,sandbox:"read-only",args:{}});
  fs.writeFileSync(path.join(legacy,"meta.json"),meta);
  const advertised=await f.client("0.6.0",{roots:[{uri:pathToFileURL(f.project).href}]});
  const listed=rpcBody(await advertised.call("workflow_list_runs"));
  assert.ok(listed.runs.some(run=>run.id===id&&run.readOnly));
  assert.equal(rpcBody(await advertised.call("workflow_status",{run_id:id})).readOnly,true);
  await advertised.close();
  const explicit=await f.client("0.6.1");
  assert.equal(rpcBody(await explicit.call("workflow_status",{run_id:id,workspace:f.project})).readOnly,true);
  assert.ok(rpcBody(await explicit.call("workflow_list_runs",{workspace:f.project})).runs.some(run=>run.id===id));
  assert.equal(fs.readFileSync(path.join(legacy,"meta.json"),"utf8"),meta);
  assert.deepEqual(fs.readdirSync(legacy).sort(),["meta.json","script.ts"]);
});

test("MCP uses one advertised file root, but never guesses among multiple roots", async (t) => {
  const f = fixture(t);
  const one = await f.client("0.6.0", { roots: [{ uri: pathToFileURL(f.project).href, name: "Project" }] });
  const created = rpcBody(await one.call("workflow_create", { script: workflowFixture("return 1;") }));
  assert.equal(rpcBody(await one.call("workflow_status", { run_id: created.run_id })).workspace, f.project);
  await one.close();
  const two = await f.client("0.6.1", { roots: [{ uri: pathToFileURL(f.project).href }, { uri: pathToFileURL(f.root).href }] });
  const rejected = await two.call("workflow_create", { script: workflowFixture("return 1;") });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /workspace|working directory/i);
});

test("MCP discovers only this plugin's version-sibling legacy history and honors a persistent data override", async (t) => {
  const f = fixture(t), id = "wf-legacy-00000000";
  const legacy = path.join(f.namespace, "0.5.0", ".codex-workflow", "runs", id);
  fs.mkdirSync(legacy, { recursive: true });
  const scriptPath = path.join(legacy, "script.ts"); fs.writeFileSync(scriptPath, "return 1;");
  fs.writeFileSync(path.join(legacy, "meta.json"), JSON.stringify({ id, name: "legacy", status: "completed", createdAt: "2026-12-01T00:00:00.000Z", workspace: f.project, scriptPath, maxConcurrency: 4, sandbox: "read-only", args: {} }));
  const data = path.join(f.root, "persistent-data");
  const client = await f.client("0.6.0", { env: { CODEX_WF_DATA_DIR: data } });
  const snapshot = rpcBody(await client.call("workflow_status", { run_id: id }));
  assert.equal(snapshot.readOnly, true); assert.equal(snapshot.status, "completed");
  assert.equal(fs.existsSync(path.join(legacy, "journal.jsonl")), false);
  const stopped = await client.call("workflow_stop", { run_id: id }); assert.equal(stopped.isError, true);
  const created = rpcBody(await client.call("workflow_create", { workspace: f.project, script: workflowFixture("return 1;") }));
  assert.ok(rpcBody(await client.call("workflow_status", { run_id: created.run_id })).scriptPath.startsWith(path.join(data, "runs") + path.sep));
});
