import { workflowFixture } from "./helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Engine } from "../dist/engine.js";

const entry = process.env.WF_TEST_ENTRY ?? fileURLToPath(new URL("../dist/index.js", import.meta.url));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "wf-publish-test-"));
  const workspace = path.join(root, "project-private");
  const dataDir = path.join(root, "history-private");
  const share = path.join(root, "team-share");
  fs.mkdirSync(workspace);
  fs.mkdirSync(share);
  const engine = new Engine(workspace, { runsRoot: path.join(dataDir, "runs") });
  const source = path.join(workspace, "source-private.txt");
  fs.writeFileSync(source, "published bytes");
  const run = engine.createRun({ name: "private run name", script: workflowFixture(`
    report({ note: "team report", location: ${JSON.stringify(workspace)}, password: "report-secret" });
    await artifact.file("build", "source-private.txt");
    return { outcome: "team result", location: ${JSON.stringify(dataDir)}, apiToken: "result-secret" };
  `) });
  t.after(() => {
    run.journal.close();
    const resolved = fs.realpathSync(root);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(resolved), /^wf-publish-test-/);
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  await run.startExecution();
  assert.equal(run.meta.status, "completed");
  run.journal.append({ k: "usage", askId: "private ask ID", attempt: 1, tokens: 12345 });
  run.journal.append({ k: "log", line: "private log secret" });
  const env = { ...process.env, CODEX_WF_DATA_DIR: dataDir, CODEX_WF_ROOT: workspace, CODEX_BIN: path.join(root, "unavailable") };
  const argv = (...args) => [entry, "publish", run.id, ...args];
  const call = (...args) => spawnSync(process.execPath, argv(...args), { cwd: workspace, env, encoding: "utf8", timeout: 20000 });
  const json = (...args) => {
    const result = call(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const reject = (args, match) => {
    const result = call(...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, match);
    assert.equal(result.stdout, "");
  };
  return { root, workspace, dataDir, share, source, run, env, argv, json, reject };
}

test("preview writes nothing and defaults to minimal metadata, then publishes those exact bytes once", async (t) => {
  const { share, run, json, reject } = await fixture(t);
  const destination = path.join(share, "nightly");
  const args = ["--destination", destination];
  const preview = json(...args);
  assert.deepEqual(fs.readdirSync(share), []);
  assert.match(preview.confirmation, /^[a-f0-9]{64}$/);
  assert.equal(preview.manifest.schemaVersion, 1);
  assert.equal(preview.manifest.runId, run.id);
  assert.equal(preview.manifest.format, "json");
  assert.deepEqual(Object.keys(JSON.parse(preview.report)), ["run"]);
  assert.doesNotMatch(preview.report, /private|12345|team result|team report|source-private/);
  assert.deepEqual(preview.manifest.files, [{ path: "report.json", bytes: Buffer.byteLength(preview.report), sha256: hash(preview.report) }]);

  const result = json(...args, "--confirmation", preview.confirmation);
  assert.equal(result.published, true);
  const bundle = path.join(destination, "bundle");
  assert.deepEqual(fs.readdirSync(bundle).sort(), ["manifest.json", "report.json"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(bundle, "manifest.json"), "utf8")), preview.manifest);
  assert.equal(fs.readFileSync(path.join(bundle, "report.json"), "utf8"), preview.report);
  reject([...args, "--confirmation", preview.confirmation], /destination already exists/i);
  const empty = path.join(share, "empty");
  fs.mkdirSync(empty);
  reject(["--destination", empty], /destination already exists/i);
  assert.deepEqual(fs.readdirSync(empty), []);
});

test("explicit sections are sanitized and published attachments have portable names and hashes", async (t) => {
  const { workspace, dataDir, share, json } = await fixture(t);
  const destination = path.join(share, "reports");
  const args = ["--destination", destination, "--format", "markdown", "--include", "reports", "--include", "result", "--attachment", "build:1"];
  const preview = json(...args);
  assert.match(preview.report, /team result/);
  assert.match(preview.report, /team report/);
  assert.match(preview.report, /attachments\/001\.txt/);
  assert.doesNotMatch(preview.report, /result-secret|report-secret|private run name|source-private|12345/);
  assert.ok(!preview.report.includes(JSON.stringify(workspace).slice(1, -1)));
  assert.ok(!preview.report.includes(JSON.stringify(dataDir).slice(1, -1)));
  assert.deepEqual(preview.manifest.files[1], {
    path: "attachments/001.txt", bytes: 15, sha256: hash("published bytes"), attachment: { id: "build", version: 1 },
  });
  json(...args, "--confirmation", preview.confirmation);
  const bundle = path.join(destination, "bundle");
  for (const file of preview.manifest.files) {
    const bytes = fs.readFileSync(path.join(bundle, file.path));
    assert.equal(bytes.length, file.bytes);
    assert.equal(hash(bytes), file.sha256);
  }
  assert.equal(fs.readFileSync(path.join(bundle, "report.md"), "utf8"), preview.report);
});

test("confirmation binds target, format, selections, and attachment bytes", async (t) => {
  const { share, source, json, reject } = await fixture(t);
  const destination = path.join(share, "reviewed");
  const args = ["--destination", destination, "--attachment", "build"];
  const { confirmation } = json(...args);
  for (const changed of [
    ["--destination", path.join(share, "another"), "--attachment", "build"],
    [...args, "--format", "markdown"],
    [...args, "--include", "result"],
  ]) reject([...changed, "--confirmation", confirmation], /confirmation is stale/i);
  fs.writeFileSync(source, "unapproved replacement");
  reject([...args, "--confirmation", confirmation], /confirmation is stale/i);
  assert.deepEqual(fs.readdirSync(share), []);
});

test("unpublished, escaped and unavailable attachments and invalid targets are rejected", async (t) => {
  const { root, workspace, share, run, reject } = await fixture(t);
  const destination = path.join(share, "invalid");
  const args = ["--destination", destination];
  fs.writeFileSync(path.join(workspace, "unpublished.txt"), "private");
  fs.writeFileSync(path.join(root, "outside.txt"), "outside");
  fs.symlinkSync(root, path.join(workspace, "outside-link"), process.platform === "win32" ? "junction" : "dir");
  run.journal.append({ k: "artifact", id: "escaped", kind: "file", path: "outside-link/outside.txt", version: 1 });
  run.journal.append({ k: "artifact", id: "missing", kind: "file", path: "missing.txt", version: 1 });
  for (const [extra, expected] of [
    [["--attachment", "unpublished.txt"], /attachment.*not published/i],
    [["--attachment", "build:2"], /attachment.*not published/i],
    [["--attachment", "escaped"], /attachment.*unavailable/i],
    [["--attachment", "missing"], /attachment.*unavailable/i],
    [["--include", "logs"], /include.*result.*reports/i],
    [["--format", "html"], /format.*json.*markdown/i],
  ]) reject([...args, ...extra], expected);
  reject(["--destination", "relative"], /destination.*absolute/i);
  reject(["--destination", path.join(share, "missing-parent", "nested")], /destination parent/i);
  reject(["--destination", path.join(run.dir, "would-write-history")], /destination.*run history/i);
  assert.deepEqual(fs.readdirSync(share), []);
});

test("concurrent publishers sharing a destination commit exactly one bundle", async (t) => {
  const { workspace, share, env, argv, json } = await fixture(t);
  const destination = path.join(share, "concurrent");
  const args = ["--destination", destination, "--attachment", "build"];
  const preview = json(...args);
  const publish = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv(...args, "--confirmation", preview.confirmation), { cwd: workspace, env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stderr }));
  });
  const results = await Promise.all([publish(), publish()]);
  assert.equal(results.filter(({ status }) => status === 0).length, 1);
  assert.match(results.find(({ status }) => status !== 0).stderr, /destination already exists/i);
  assert.deepEqual(fs.readdirSync(share), ["concurrent"]);
  assert.equal(fs.readFileSync(path.join(destination, "bundle", "attachments", "001.txt"), "utf8"), "published bytes");
});


test("a POSIX team can read the entire published bundle with the share's group permissions", { skip: process.platform === "win32" }, async (t) => {
  const { share, json } = await fixture(t);
  fs.chmodSync(share, 0o770);
  const destination = path.join(share, "team-readable");
  const args = ["--destination", destination, "--attachment", "build"];
  const { confirmation } = json(...args);
  json(...args, "--confirmation", confirmation);
  const bundle = path.join(destination, "bundle");
  for (const dir of [destination, bundle, path.join(bundle, "attachments")]) {
    assert.equal(fs.statSync(dir).mode & 0o050, 0o050, dir);
  }
  for (const file of ["manifest.json", "report.json", "attachments/001.txt"]) {
    assert.equal(fs.statSync(path.join(bundle, file)).mode & 0o040, 0o040, file);
  }
});
