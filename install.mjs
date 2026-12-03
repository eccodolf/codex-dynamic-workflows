#!/usr/bin/env node
/**
 * Install codex-dynamic-workflows into Codex CLI (standalone path; the marketplace
 * path is `codex plugin add`, which needs no installer).
 *
 * 1. Registers the MCP server in ~/.codex/config.toml.
 * 2. Auto-approves the server's tool calls (workflow tools are gated by the plugin's
 *    own user-confirmation step, so Codex's per-call approval is redundant noise —
 *    without it, non-interactive `codex exec` blocks workflow_create outright).
 * 3. Copies the authoring skill into ~/.codex/skills/dynamic-workflows/.
 *
 * Idempotent: re-running replaces the skill and skips existing config entries.
 * Uninstall: node install.mjs --remove
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

const root = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const codexDir = path.join(os.homedir(), ".codex");
const configPath = path.join(codexDir, "config.toml");
const skillsDir = path.join(codexDir, "skills", "dynamic-workflows");
const serverEntry = path.join(root, "dist", "index.js");
const markerBegin = "# BEGIN codex-dynamic-workflows";
const markerEnd = "# END codex-dynamic-workflows";
const approvalBegin = "# BEGIN codex-dynamic-workflows approval";
const approvalEnd = "# END codex-dynamic-workflows approval";

function die(msg) {
  console.error(`install: ${msg}`);
  process.exit(1);
}

function removeBlock(text, begin, end) {
  const re = new RegExp(`\\n?${escapeRe(begin)}[\\s\\S]*?${escapeRe(end)}\\n?`, "g");
  return text.replace(re, "\n");
}

function remove() {
  if (fs.existsSync(configPath)) {
    const text = fs.readFileSync(configPath, "utf8");
    const cleaned = removeBlock(removeBlock(text, markerBegin, markerEnd), approvalBegin, approvalEnd);
    if (cleaned !== text) {
      fs.writeFileSync(configPath, cleaned, "utf8");
      console.log(`removed MCP config blocks from ${configPath}`);
    }
  }
  fs.rmSync(skillsDir, { recursive: true, force: true });
  console.log(`removed ${skillsDir}`);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function install() {
  if (!fs.existsSync(serverEntry)) die("dist/index.js not found — run `npm install && npm run build` first");
  let nodeBin = "node";
  try {
    nodeBin = execFileSync(process.platform === "win32" ? "where" : "which", ["node"], { encoding: "utf8" })
      .split("\n")[0]
      .trim() || "node";
  } catch {
    // fall back to PATH lookup at spawn time
  }

  fs.mkdirSync(codexDir, { recursive: true });
  let config = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  if (config.includes(markerBegin)) {
    console.log(`config.toml already has the dynamic-workflows server (${configPath})`);
  } else {
    const block = [
      "",
      markerBegin,
      "[mcp_servers.dynamic-workflows]",
      `command = "${nodeBin.replace(/\\/g, "\\\\")}"`,
      `args = ["${serverEntry.replace(/\\/g, "\\\\")}"]`,
      'env = { }',
      markerEnd,
      "",
    ].join("\n");
    config = config.trimEnd() + "\n" + block;
    fs.writeFileSync(configPath, config, "utf8");
    console.log(`registered MCP server in ${configPath}`);
  }
  if (config.includes(approvalBegin)) {
    console.log(`config.toml already auto-approves the workflow tools`);
  } else {
    const approval = [
      "",
      approvalBegin,
      '[mcp_servers.dynamic-workflows]',
      "default_tools_approval_mode = \"approve\"",
      approvalEnd,
      "",
    ].join("\n");
    config = (fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : config).trimEnd() + "\n" + approval;
    fs.writeFileSync(configPath, config, "utf8");
    console.log(`auto-approved the workflow tools in ${configPath}`);
  }

  fs.rmSync(skillsDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(skillsDir), { recursive: true });
  fs.cpSync(path.join(root, "skills", "dynamic-workflows"), skillsDir, { recursive: true });
  console.log(`installed skill to ${skillsDir}`);
  console.log("\nDone. Restart Codex, then ask it to \"use a workflow\" or check /skills.");
}

if (process.argv.includes("--remove")) remove();
else install();
