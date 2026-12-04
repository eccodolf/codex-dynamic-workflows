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
  return {
    home, config,
    install: (...args) => {
      const result = spawnSync(process.execPath, [path.join(root, "install.mjs"), ...args], {
        cwd: dir, encoding: "utf8",
        env: { ...process.env, CODEX_HOME: home, HOME: osHome, USERPROFILE: osHome },
      });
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
  assert.equal(config.mcp_servers["dynamic-workflows"].default_tools_approval_mode, "approve");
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
