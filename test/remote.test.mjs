import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Store } from "../dist/store.js";
import { sha256 } from "../dist/util.js";
import { makeWorkspace, workflowFixture } from "./helpers.mjs";

const entry = process.env.WF_TEST_ENTRY ?? fileURLToPath(new URL("../dist/index.js", import.meta.url));
const digest = "0".repeat(64);
const requestId = "8dba585c-a85c-4c64-bc99-d1b3166cafcc";

function fixture(t) {
  const workspace = makeWorkspace("wf-remote");
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const project = path.join(workspace, "project");
  fs.mkdirSync(project);
  const config = path.join(workspace, "worker.json");
  const data = path.join(workspace, "worker-state");
  const env = {
    ...process.env, CODEX_WF_REMOTE_CONFIG: config, CODEX_WF_DATA_DIR: data,
    CODEX_WF_ROOT: path.dirname(workspace), CODEX_BIN: path.join(workspace, "unavailable-cli"),
  };
  const store = new Store(project);
  const save = (script, pin = true) => {
    const saved = store.save({
      name: "example", description: "Fixture", scope: "project", script: workflowFixture(script), overwrite: true,
      args: { label: { type: "string", description: "Label", default: "default label" } },
    });
    if (pin) fs.writeFileSync(config, JSON.stringify({
      version: 1, jobs: { sample: { workspace: project, workflow: saved.name, scriptDigest: sha256(saved.script) } },
    }));
    return saved;
  };
  const request = (op, options) => JSON.stringify({ version: 1, op, job: "sample", ...options }) + "\n";
  const worker = (op, options, callEnv = env) => spawnSync(process.execPath, [entry, "remote-worker"], {
    cwd: workspace, env: callEnv, input: request(op, options), encoding: "utf8", timeout: 8000,
  });
  const read = (call) => {
    assert.equal(call.status, 0, call.stderr || call.stdout);
    return JSON.parse(call.stdout);
  };
  const reject = (call, diagnostic) => {
    assert.notEqual(call.status, 0);
    assert.equal(call.stderr, "");
    assert.match(JSON.parse(call.stdout).error, diagnostic);
  };
  return { workspace, project, config, data, env, save, request, worker, read, reject };
}

test("the built worker previews a pinned job and returns its result and durable status", (t) => {
  const { workspace, data, save, worker, read } = fixture(t);
  const saved = save("return { label: args.label };");
  const prepared = read(worker("prepare", {}));
  assert.equal(prepared.plan.savedWorkflow.id, saved.id);
  assert.equal(prepared.plan.savedWorkflow.revision, saved.revision);
  assert.deepEqual(prepared.plan.args, { label: "default label" });
  assert.equal(prepared.plan.sandbox, "read-only");
  assert.equal(prepared.plan.worldCommands, "deny");
  assert.match(prepared.confirmation, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(prepared).includes(workspace));
  assert.equal(fs.existsSync(data), false);

  const options = { confirmation: prepared.confirmation, requestId };
  const run = read(worker("run", options));
  assert.equal(run.status, "completed");
  assert.deepEqual(run.result, { label: "default label" });
  assert.deepEqual(read(worker("status", { requestId })), run);
  assert.deepEqual(read(worker("run", options)), run);
  assert.deepEqual(fs.readdirSync(path.join(data, "runs")), [run.runId]);
});

test("the worker rejects unknown or changed authority before writing a run", (t) => {
  const { config, data, env, save, worker, read, reject } = fixture(t);
  save("return args.label;");
  reject(worker("prepare", {}, { ...env, CODEX_WF_REMOTE_CONFIG: "" }), /configuration/);
  reject(worker("prepare", { job: "unknown" }), /job/);
  reject(worker("prepare", { job: "constructor" }), /job/);
  reject(worker("prepare", { script: "return 1;" }), /unexpected/i);
  reject(worker("prepare", { args: [] }), /argument/);
  reject(worker("prepare", { args: { invalid: "no" } }), /argument/);
  reject(worker("status", { requestId }), /request/);
  reject(worker("run", { confirmation: digest, requestId }), /confirmation/);
  const prepared = read(worker("prepare", { args: { label: "fixed" } }));
  reject(worker("run", { confirmation: prepared.confirmation, requestId }), /confirmation/);
  save('return "changed";', false);
  reject(worker("prepare", {}), /pinned/);
  save('return "changed";');
  reject(worker("run", { confirmation: prepared.confirmation, requestId, args: { label: "fixed" } }), /confirmation/);
  fs.writeFileSync(config, "{");
  reject(worker("prepare", {}), /configuration/);
  assert.equal(fs.existsSync(data), false);
});

test("concurrent SSH requests for the same ID create one run and cannot change its arguments", async (t) => {
  const { workspace, data, env, save, request, worker, read, reject } = fixture(t);
  save('return args.label;');
  const { confirmation } = read(worker("prepare", {}));
  const launch = async () => {
    const child = spawn(process.execPath, [entry, "remote-worker"], { cwd: workspace, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdin.end(request("run", { requestId, confirmation }));
    const [status] = await once(child, "close");
    return read({ status, stdout, stderr });
  };
  const responses = await Promise.all([launch(), launch()]);
  assert.ok(responses.some(({ status }) => status === "completed"));
  const run = read(worker("status", { requestId }));
  assert.ok(responses.every((response) => !response.runId || response.runId === run.runId));
  assert.deepEqual(fs.readdirSync(path.join(data, "runs")), [run.runId]);
  const args = { label: "new" };
  const changed = read(worker("prepare", { args }));
  reject(worker("run", { requestId, args, confirmation: changed.confirmation }), /already bound/);
});

test("a repeat returns the original run after the saved definition changes", (t) => {
  const { save, worker, read, reject } = fixture(t);
  save("return args.label;");
  const { confirmation } = read(worker("prepare", {}));
  const options = { requestId, confirmation };
  const original = read(worker("run", options));
  save('return "new revision";', false);
  assert.deepEqual(read(worker("run", options)), original);
  reject(worker("run", { ...options, args: { label: "different" } }), /already bound/);
});

test("durable status survives archiving the checkout but stays bound to its configured job", (t) => {
  const { workspace, project, config, save, worker, read, reject } = fixture(t);
  save("return args.label;");
  const { confirmation } = read(worker("prepare", {}));
  const options = { requestId, confirmation };
  const original = read(worker("run", options));
  const archive = path.join(workspace, "archive");
  fs.renameSync(project, archive);
  assert.deepEqual(read(worker("status", { requestId })), original);
  assert.deepEqual(read(worker("run", options)), original);
  reject(worker("prepare", {}), /workspace.*unavailable/i);
  const changed = JSON.parse(fs.readFileSync(config, "utf8"));
  changed.jobs.sample.workspace = archive;
  fs.writeFileSync(config, JSON.stringify(changed));
  reject(worker("status", { requestId }), /no longer belongs/);
});

test("worker bounds input and output and applies its world command policy", (t) => {
  const { save, worker, read, reject } = fixture(t);
  save('return await world.run("node", ["--version"]);');
  reject(worker("prepare", { args: { label: "x".repeat(33_000) } }), /exceeds/);
  const blocked = read(worker("prepare", {}));
  assert.equal(read(worker("run", { requestId, confirmation: blocked.confirmation })).status, "errored");
  save('return "x".repeat(66_000);');
  const prepared = read(worker("prepare", {}));
  const latest = read(worker("run", { requestId: "9dba585c-a85c-4c64-bc99-d1b3166cafcc", confirmation: prepared.confirmation }));
  assert.equal(latest.status, "completed");
  assert.equal(latest.result, undefined);
  assert.equal(latest.resultOmitted, true);
});

test("the SSH client requires a host alias and uses only the configured subsystem", (t) => {
  const { workspace, env, save, read } = fixture(t);
  save("return args.label;");
  const shim = path.join(workspace, "ssh.mjs");
  fs.writeFileSync(shim, `
    import { spawn } from "node:child_process";
    import assert from "node:assert/strict";
    assert.deepEqual(process.argv.slice(2), [
      "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ClearAllForwardings=yes",
      "-o", "ConnectTimeout=10", "-s", "test-host", "codex-dynamic-workflows",
    ]);
    const child = spawn(process.execPath, [process.env.TEST_REMOTE_ENTRY, "remote-worker"],
      { stdio: "inherit" });
    child.on("exit", (code) => { process.exitCode = code; });
  `);
  const windows = process.platform === "win32";
  const launcher = path.join(workspace, windows ? "ssh.cmd" : "ssh");
  fs.writeFileSync(launcher, windows ? '@"%TEST_REMOTE_NODE%" "%TEST_REMOTE_SHIM%" %*\r\n'
    : '#!/bin/sh\nexec "$TEST_REMOTE_NODE" "$TEST_REMOTE_SHIM" "$@"\n', { mode: 0o700 });
  const callEnv = { ...env, TEST_REMOTE_NODE: process.execPath, TEST_REMOTE_SHIM: shim, TEST_REMOTE_ENTRY: entry };
  const pathKey = Object.keys(callEnv).find((key) => key.toLowerCase() === "path") ?? "PATH";
  callEnv[pathKey] = workspace + path.delimiter + (callEnv[pathKey] ?? "");
  const cli = (...argv) => spawnSync(process.execPath, [entry, "remote", ...argv], {
    cwd: workspace, env: callEnv, encoding: "utf8", timeout: 8000,
  });
  const prepared = read(cli("prepare", "test-host", "sample", "--args", '{"label":"SSH"}'));
  const run = read(cli("run", "test-host", "sample", "--request-id", requestId,
    "--confirmation", prepared.confirmation, "--args", '{"label":"SSH"}'));
  assert.equal(run.result, "SSH");
  assert.deepEqual(read(cli("status", "test-host", "sample", "--request-id", requestId)), run);
  const failed = cli("prepare", "--", "-oProxyCommand=whoami", "sample");
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /host alias/);
});
