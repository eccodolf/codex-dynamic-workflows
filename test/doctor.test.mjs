import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setupStub, stubLogPath } from "./helpers.mjs";

const entry = path.resolve(process.env.WF_TEST_ENTRY ?? "dist/index.js");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-doctor-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const workspace = path.join(root, "project");
  const home = path.join(root, "codex-home");
  const data = path.join(root, "state");
  const temporary = path.join(root, "temp");
  for (const dir of [workspace, home, temporary]) fs.mkdirSync(dir);
  const config = path.join(home, "config.toml");
  fs.writeFileSync(config, "# preserve existing configuration\n");
  const previous = process.env.CODEX_BIN;
  const codex = setupStub(path.join(root, "stub"));
  if (previous === undefined) delete process.env.CODEX_BIN;
  else process.env.CODEX_BIN = previous;
  const log = stubLogPath(root);
  const env = {
    ...process.env, CODEX_HOME: home, CODEX_WF_ROOT: workspace, CODEX_WF_DATA_DIR: data,
    CODEX_BIN: codex, WF_STUB_LOG: log, TMPDIR: temporary, TEMP: temporary, TMP: temporary,
  };
  return { root, workspace, home, data, temporary, config, log, env };
}

function invoke(mode, f, overrides = {}) {
  const result = spawnSync(process.execPath, [entry, mode], {
    cwd: f.workspace, env: { ...f.env, ...overrides }, encoding: "utf8", input: "", timeout: 20_000,
  });
  assert.ifError(result.error);
  assert.ok(result.stdout.trim(), mode + " must return a JSON report. stderr: " + result.stderr);
  return { status: result.status, report: JSON.parse(result.stdout) };
}

test("doctor verifies the exact CLI launcher and the bundled MCP without touching user data", (t) => {
  const f = fixture(t);
  const { status, report } = invoke("doctor", f);
  assert.equal(status, 0, JSON.stringify(report));
  assert.equal(report.ok, true);
  assert.equal(report.checks.node.version, process.versions.node);
  assert.equal(report.checks.codex.version, "0.173.0");
  assert.equal(report.checks.codex.source, "override");
  assert.equal(report.checks.workspace.path, f.workspace);
  assert.equal(report.checks.storage.path, path.join(f.data, "runs"));
  assert.ok(report.checks.mcp.tools.includes("workflow_create"));
  assert.ok(report.checks.mcp.tools.includes("workflow_status"));
  assert.equal(fs.readFileSync(f.config, "utf8"), "# preserve existing configuration\n");
  assert.equal(fs.existsSync(f.data), false);
  assert.equal(fs.existsSync(f.log), false);
});

test("doctor reports missing Codex and invalid workspace and storage independently", (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.data, "not a directory");
  const { status, report } = invoke("doctor", f, {
    CODEX_BIN: path.join(f.root, "missing-codex"), CODEX_WF_ROOT: path.join(f.root, "missing-workspace"),
  });
  assert.equal(status, 1);
  assert.equal(report.ok, false);
  for (const name of ["codex", "workspace", "storage"]) {
    assert.equal(report.checks[name].ok, false);
    assert.ok(report.checks[name].error);
  }
  assert.equal(report.checks.mcp.ok, true);
  assert.equal(fs.readFileSync(f.data, "utf8"), "not a directory");
});

test("demo executes a built-in workflow without Codex or files left in the caller's storage", (t) => {
  const f = fixture(t);
  const { status, report } = invoke("demo", f, { CODEX_BIN: path.join(f.root, "missing-codex") });
  assert.equal(status, 0, JSON.stringify(report));
  assert.equal(report.status, "completed");
  assert.deepEqual(report.phases, ["Read sample", "Report result"]);
  assert.deepEqual(report.reports, [{ item: { lines: 2 } }]);
  assert.equal(report.result, "Local workflow completed.");
  assert.deepEqual(fs.readdirSync(f.workspace), []);
  assert.deepEqual(fs.readdirSync(f.temporary), []);
  assert.deepEqual(fs.readdirSync(f.home), ["config.toml"]);
  assert.equal(fs.existsSync(f.data), false);
});
