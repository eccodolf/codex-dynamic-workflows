import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { workflowFixture } from "./helpers.mjs";

const entry = process.env.WF_TEST_ENTRY ?? fileURLToPath(new URL("../dist/index.js", import.meta.url));

function fixture(t) {
  const temp = fs.realpathSync(os.tmpdir());
  const workspace = fs.mkdtempSync(path.join(temp, "wf-check-"));
  t.after(() => {
    const resolved = fs.realpathSync(workspace);
    assert.equal(path.dirname(resolved), temp);
    assert.match(path.basename(resolved), /^wf-check-/);
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const env = {
    ...process.env,
    CODEX_WF_ROOT: path.join(workspace, "unused-codex-root"),
    CODEX_WF_DATA_DIR: path.join(workspace, "unused-data"),
    CODEX_WF_HOME: path.join(workspace, "unused-library"),
    CODEX_WF_MODE: "off",
    CODEX_WF_MAX_ACTIVE_AGENTS: "invalid-for-an-engine",
    CODEX_BIN: path.join(workspace, "unavailable-model"),
  };
  const cli = (...args) => spawnSync(process.execPath, [entry, ...args], { cwd: workspace, env, encoding: "utf8", timeout: 20000 });
  const write = (name, source) => fs.writeFileSync(path.join(workspace, name), source);
  const check = (name, expectedStatus) => {
    const result = cli("check", name);
    assert.equal(result.error, undefined);
    assert.equal(result.status, expectedStatus, result.stderr);
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout);
  };
  return { workspace, cli, write, check };
}

test("check summarizes Codex TypeScript without starting a workflow or writing data", (t) => {
  const { workspace, write, check } = fixture(t);
  const name = "workflow example.ts";
  write(name, workflowFixture([
    'phase("review");',
    'await world.run("node", ["-e", "require(\'node:fs\').writeFileSync(\'not-executed\', \'unexpected\')"]);',
    'await agent("reviewer").ask("Review these changes.");',
    'return await hole<string>("approval", "Review the report.");',
  ].join("\n")));
  const result = check(name, 0);
  assert.equal(result.ok, true);
  assert.equal(result.file, path.join(workspace, name));
  assert.equal(result.format, "typescript");
  assert.deepEqual(result.phases, ["review"]);
  assert.deepEqual(result.agents, ["reviewer"]);
  assert.deepEqual(result.commands, ["node"]);
  assert.deepEqual(result.holes, [{ name: "approval", line: 4 }]);
  assert.deepEqual(fs.readdirSync(workspace), [name]);
});

test("ordinary TypeScript diagnostics identify the original file, line and column", (t) => {
  const { workspace, write, check } = fixture(t);
  write("bad.ts", 'phase("review");\nconst count: number = "bad";\nreturn count;\n');
  const result = check("bad.ts", 1);
  assert.equal(result.ok, false);
  const diagnostic = result.diagnostics.find(({ category }) => category === "error");
  assert.equal(diagnostic.file, path.join(workspace, "bad.ts"));
  assert.equal(diagnostic.line, 2);
  assert.equal(diagnostic.col, 7);
  assert.match(diagnostic.message, /string.*number/i);
});

test("native ZCode metadata stays opaque and body diagnostics keep original positions", (t) => {
  const { workspace, write, check } = fixture(t);
  const name = "native.dwf.ts";
  const header = ["\ufeff", "", "/* zcode-workflow", "description: |", "  private-header", "*/"];
  write(name, [...header, workflowFixture('phase("read");'), 'return await hole("review", "Review");'].join("\r\n"));
  const result = check(name, 0);
  assert.equal(result.format, "zcode-typescript-body");
  assert.deepEqual(result.phases, ["read"]);
  assert.deepEqual(result.holes, [{ name: "review", line: 8 }]);
  assert.doesNotMatch(JSON.stringify(result), /private-header/);

  write(name, [...header, 'const count: number = "bad";', 'return count;'].join("\r\n"));
  const invalid = check(name, 1);
  assert.equal(invalid.diagnostics[0].file, path.join(workspace, name));
  assert.equal(invalid.diagnostics[0].line, 7);
  assert.equal(invalid.diagnostics[0].col, 7);
});

test("missing and unterminated saved-workflow headers and foreign workflow calls fail clearly", (t) => {
  const { write, check } = fixture(t);
  for (const [source, line, diagnostic] of [
    ["return 1;", 1, /missing.*frontmatter/i],
    ["\n/* zcode-workflow\ndescription: review\nreturn 1;", 2, /unterminated.*frontmatter/i],
  ]) {
    write("malformed.dwf.ts", source);
    const result = check("malformed.dwf.ts", 1);
    assert.equal(result.diagnostics[0].line, line);
    assert.match(result.diagnostics[0].message, diagnostic);
  }
  write("foreign.dwf.ts", "/* zcode-workflow\ndescription: review\n*/\nreturn await foreignWorkflowTask('review');");
  const result = check("foreign.dwf.ts", 1);
  assert.match(result.hint, /unsupported.*ZCode.*DSL/i);
  assert.equal(result.diagnostics[0].line, 4);
  assert.match(result.diagnostics[0].message, /foreignWorkflowTask/);
});

test("check reports local file errors and bounds input size", (t) => {
  const { workspace, write, check } = fixture(t);
  fs.mkdirSync(path.join(workspace, "directory.ts"));
  write("too-large.ts", Buffer.alloc(1024 * 1024 + 1, 32));
  for (const [name, message] of [
    ["missing.ts", /cannot read/i],
    ["directory.ts", /regular file/i],
    ["too-large.ts", /1 MiB/i],
  ]) {
    const result = check(name, 1);
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics[0].line, 0);
    assert.match(result.diagnostics[0].message, message);
  }
});

test("check refuses a FIFO without waiting for a writer", { skip: process.platform === "win32" }, (t) => {
  const { workspace, check } = fixture(t);
  const fifo = spawnSync("mkfifo", [path.join(workspace, "pipe.ts")]);
  assert.equal(fifo.status, 0, String(fifo.stderr));
  assert.match(check("pipe.ts", 1).diagnostics[0].message, /regular file/i);
});

test("check appears in help and requires exactly one path", (t) => {
  const { cli } = fixture(t);
  for (const argv of [["--help"], ["check", "--help"]]) {
    const help = cli(...argv);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /\bcheck PATH\b/);
  }
  for (const argv of [["check"], ["check", "one.ts", "two.ts"]]) {
    const missing = cli(...argv);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /check requires exactly one PATH/i);
  }
});
