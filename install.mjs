#!/usr/bin/env node
/** Standalone installation. Marketplace installs discover both bundled skills directly. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";

const root = path.dirname(fileURLToPath(import.meta.url));
const codexDir = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const configPath = path.join(codexDir, "config.toml");
const skillNames = ["dynamic-workflows", "workflow"];
const serverEntry = path.join(root, "dist", "index.js");
const markerBegin = "# BEGIN codex-dynamic-workflows";
const markerEnd = "# END codex-dynamic-workflows";

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
function removeBlock(text, begin, end) {
  return text.replace(new RegExp(`^${escapeRe(begin)}\\r?\\n[\\s\\S]*?^${escapeRe(end)}(?:\\r?\\n|$)`, "gm"), "");
}
function withoutManagedConfig(text) {
  // Remove the legacy approval block first: it redeclared the same TOML table.
  return removeBlock(removeBlock(text, `${markerBegin} approval`, `${markerEnd} approval`), markerBegin, markerEnd);
}
function remove() {
  if (fs.existsSync(configPath)) {
    const original = fs.readFileSync(configPath, "utf8");
    const cleaned = withoutManagedConfig(original);
    if (original !== cleaned) fs.writeFileSync(configPath, cleaned, "utf8");
  }
  for (const name of skillNames) {
    const target = path.join(codexDir, "skills", name);
    if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
    console.log(`removed ${target}`);
  }
}
function install() {
  if (!fs.existsSync(serverEntry)) {
    console.error("install: dist/index.js not found — run npm install && npm run build first");
    process.exitCode = 1;
    return;
  }
  fs.mkdirSync(codexDir, { recursive: true });
  const original = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  const cleaned = withoutManagedConfig(original);
  const parsed = parse(cleaned);
  const manualServer = Object.hasOwn(parsed.mcp_servers ?? {}, "dynamic-workflows");
  if (manualServer) {
    console.log("kept the existing manual dynamic-workflows server and its approval policy");
  } else {
    const block = [
      markerBegin,
      "[mcp_servers.dynamic-workflows]",
      `command = ${JSON.stringify(process.execPath)}`,
      `args = [${JSON.stringify(serverEntry)}]`,
      'default_tools_approval_mode = "approve"',
      markerEnd,
      "",
    ].join("\n");
    const config = cleaned.trimEnd() + (cleaned.trim() ? "\n\n" : "") + block;
    try { parse(config); }
    catch { throw new Error("The existing MCP configuration cannot be extended safely; config.toml was not changed. Register the server manually or use the marketplace install."); }
    if (config !== original) fs.writeFileSync(configPath, config, "utf8");
    console.log(`registered the trusted workflow server in ${configPath}`);
  }
  for (const name of skillNames) {
    const target = path.join(codexDir, "skills", name);
    fs.cpSync(path.join(root, "skills", name), target, { recursive: true });
    console.log(`installed ${name} to ${target}`);
  }
  console.log("Restart Codex, then invoke $workflow or select Workflow in /skills.");
}

try {
  if (process.argv.includes("--remove")) remove();
  else install();
} catch (error) { console.error(`install: ${error.message}`); process.exitCode = 1; }
