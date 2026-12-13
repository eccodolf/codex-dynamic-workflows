import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { parse } from "smol-toml";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
function fixture(t, initial = 'model = "fixture-model"\n\n[mcp_servers.keep]\ncommand = "keep-me"\n') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-install-"));
  const home = path.join(dir, "custom codex home");
  const osHome = path.join(dir, "os-home");
  fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(osHome);
  const config = path.join(home, "config.toml");
  fs.writeFileSync(config, initial);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const run = (args = [], nodeOptions = []) => spawnSync(process.execPath, [...nodeOptions, path.join(root, "install.mjs"), ...args], {
    cwd: dir, encoding: "utf8",
    env: { ...process.env, CODEX_HOME: home, HOME: osHome, USERPROFILE: osHome },
  });
  return {
    dir, home, config, run,
    install: (...args) => {
      const result = run(args);
      assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    },
  };
}

test("standalone install respects CODEX_HOME, installs both skills and writes valid TOML", (t) => {
  const f = fixture(t);
  f.install();
  for (const name of ["workflow", "dynamic-workflows"]) {
    const file = path.join(f.home, "skills", name, "SKILL.md");
    assert.ok(fs.existsSync(file), `${name} must be installed in CODEX_HOME`);
    assert.equal(fs.readFileSync(file, "utf8"), fs.readFileSync(path.join(root, "skills", name, "SKILL.md"), "utf8"));
  }
  assert.ok(fs.existsSync(path.join(f.home, "skills", "workflow", "agents", "openai.yaml")));
  const config = parse(fs.readFileSync(f.config, "utf8"));
  assert.equal(config.model, "fixture-model");
  assert.equal(config.mcp_servers.keep.command, "keep-me");
  assert.equal(config.mcp_servers["dynamic-workflows"].command, process.execPath);
  assert.deepEqual(config.mcp_servers["dynamic-workflows"].args, [path.join(root, "dist", "index.js"), "--service"]);
  assert.equal(config.mcp_servers["dynamic-workflows"].default_tools_approval_mode, undefined);
});

test("repeat install is idempotent and uninstall leaves unrelated config and skills intact", (t) => {
  const f = fixture(t);
  const other = path.join(f.home, "skills", "user-skill");
  fs.mkdirSync(other, { recursive: true }); fs.writeFileSync(path.join(other, "SKILL.md"), "user content");
  f.install(); const first = fs.readFileSync(f.config, "utf8");
  f.install(); assert.equal(fs.readFileSync(f.config, "utf8"), first);
  f.install("--remove");
  assert.deepEqual(JSON.parse(JSON.stringify(parse(fs.readFileSync(f.config, "utf8")))), { model: "fixture-model", mcp_servers: { keep: { command: "keep-me" } } });
  assert.equal(fs.readFileSync(path.join(other, "SKILL.md"), "utf8"), "user content");
  assert.equal(fs.existsSync(path.join(f.home, "skills", "workflow")), false);
  assert.equal(fs.existsSync(path.join(f.home, "skills", "dynamic-workflows")), false);
});

test("upgrading legacy approval blocks removes duplicate MCP table declarations", (t) => {
  const f = fixture(t, `model = "keep"\n# BEGIN codex-dynamic-workflows\n[mcp_servers.dynamic-workflows]\ncommand = "old-node"\n# END codex-dynamic-workflows\n# BEGIN codex-dynamic-workflows approval\n[mcp_servers.dynamic-workflows]\ndefault_tools_approval_mode = "approve"\n# END codex-dynamic-workflows approval\n`);
  f.install();
  const config = parse(fs.readFileSync(f.config, "utf8"));
  assert.equal(config.model, "keep");
  assert.equal(config.mcp_servers["dynamic-workflows"].command, process.execPath);
  assert.equal(config.mcp_servers["dynamic-workflows"].default_tools_approval_mode, undefined);
});

test("manual dotted and inline TOML server registrations are preserved", (t) => {
  for (const initial of [
    'mcp_servers.dynamic-workflows.command = "custom-node"\n',
    'mcp_servers = { dynamic-workflows = { command = "custom-node" } }\n',
  ]) {
    const f = fixture(t, initial);
    f.install();
    assert.deepEqual(parse(fs.readFileSync(f.config, "utf8")), parse(initial));
  }
});

test("sealed inline MCP tables are never corrupted when they cannot be extended", (t) => {
  const initial = 'mcp_servers = { keep = { command = "keep" } }\n';
  const f = fixture(t, initial);
  assert.throws(() => f.install(), /cannot be extended safely/);
  assert.equal(fs.readFileSync(f.config, "utf8"), initial);
});

test("manual MCP registration is preserved instead of appending a duplicate or changing permissions", (t) => {
  const initial = '[mcp_servers.dynamic-workflows]\ncommand = "my-wrapper"\ndefault_tools_approval_mode = "prompt"\n';
  const f = fixture(t, initial);
  f.install();
  assert.deepEqual(parse(fs.readFileSync(f.config, "utf8")), parse(initial));
  f.install("--remove");
  assert.deepEqual(parse(fs.readFileSync(f.config, "utf8")), parse(initial));
});

test("auto-approval is opt-in and survives reinstall", (t) => {
  const f = fixture(t);
  const help = f.run(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--auto-approve/);
  assert.equal(parse(fs.readFileSync(f.config, "utf8")).mcp_servers["dynamic-workflows"], undefined);
  f.install("--auto-approve");
  f.install();
  assert.equal(parse(fs.readFileSync(f.config, "utf8")).mcp_servers["dynamic-workflows"].default_tools_approval_mode, "approve");
});

test("install checks both skill destinations before changing any target", (t) => {
  const f = fixture(t);
  const skills = path.join(f.home, "skills");
  fs.mkdirSync(path.join(skills, "workflow"), { recursive: true });
  const existing = path.join(skills, "workflow", "SKILL.md");
  fs.writeFileSync(existing, "My workflow\n");
  const original = fs.readFileSync(f.config, "utf8");
  const result = f.run();
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /workflow/);
  assert.equal(fs.readFileSync(existing, "utf8"), "My workflow\n");
  assert.equal(fs.readFileSync(f.config, "utf8"), original);
  assert.equal(fs.existsSync(path.join(skills, "dynamic-workflows")), false);
});

test("remove preserves same-name skills with no ownership record", (t) => {
  const f = fixture(t);
  const target = path.join(f.home, "skills", "workflow", "SKILL.md");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "My workflow\n");
  f.install("--remove");
  assert.equal(fs.readFileSync(target, "utf8"), "My workflow\n");
});

test("update and remove preserve edited files, added files and managed config edits", (t) => {
  const f = fixture(t);
  f.install();
  const workflow = path.join(f.home, "skills", "workflow");
  const edited = path.join(workflow, "SKILL.md");
  const added = path.join(workflow, "project-notes.md");
  fs.writeFileSync(edited, "Customized workflow\n");
  fs.writeFileSync(added, "My notes\n");
  const modifiedConfig = fs.readFileSync(f.config, "utf8").replace(
    "# END codex-dynamic-workflows",
    'enabled = false\n# END codex-dynamic-workflows',
  );
  fs.writeFileSync(f.config, modifiedConfig);
  f.install();
  f.install("--remove");
  f.install("--remove");
  assert.equal(fs.readFileSync(edited, "utf8"), "Customized workflow\n");
  assert.equal(fs.readFileSync(added, "utf8"), "My notes\n");
  assert.equal(fs.readFileSync(f.config, "utf8"), modifiedConfig);
  assert.equal(fs.existsSync(path.join(workflow, "agents", "openai.yaml")), false);
});

test("a write failure rolls back the standalone installation", (t) => {
  const f = fixture(t);
  const original = fs.readFileSync(f.config, "utf8");
  const injection = path.join(f.dir, "write-failure.cjs");
  const target = JSON.stringify(f.config);
  fs.writeFileSync(injection, [
    'const fs = require("node:fs");',
    'const rename = fs.renameSync;',
    'fs.renameSync = (from, to) => {',
    '  if (to === ' + target + ') throw new Error("injected config write failure");',
    '  return rename(from, to);',
    '};',
    'require("node:module").syncBuiltinESMExports();',
  ].join("\n"));
  const result = f.run([], ["--require", injection]);
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, /injected config write failure/);
  assert.equal(fs.readFileSync(f.config, "utf8"), original);
  assert.deepEqual(fs.readdirSync(f.home), ["config.toml"]);
  f.install();
});
