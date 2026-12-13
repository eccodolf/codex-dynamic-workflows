#!/usr/bin/env node
/** Standalone installation. Marketplace installs discover both bundled skills directly. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";

const root = path.dirname(fileURLToPath(import.meta.url));
const codexDir = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
const configPath = path.join(codexDir, "config.toml");
const skillsDir = path.join(codexDir, "skills");
const statePath = path.join(codexDir, ".codex-dynamic-workflows-install.json");
const skillNames = ["dynamic-workflows", "workflow"];
const serverName = "dynamic-workflows";
const serverEntry = path.join(root, "dist", "index.js");
const markerBegin = "# BEGIN codex-dynamic-workflows";
const markerEnd = "# END codex-dynamic-workflows";
const approval = 'default_tools_approval_mode = "approve"';

function stat(target) {
  return fs.lstatSync(target, { throwIfNoEntry: false });
}

function requireDirectory(target) {
  const info = stat(target);
  if (info && !info.isDirectory()) throw new Error("Expected a directory at " + target);
  return Boolean(info);
}

function readFile(target) {
  const info = stat(target);
  if (!info) return undefined;
  if (!info.isFile()) throw new Error("Expected a regular file at " + target);
  return fs.readFileSync(target);
}

function digest(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

function readState(contents) {
  if (!contents) return undefined;
  const state = JSON.parse(contents.toString("utf8"));
  if (state?.version !== 1 || !state.files || typeof state.files !== "object" || Array.isArray(state.files) ||
      !(state.config === null || typeof state.config === "string" &&
        state.config.trimStart().startsWith(markerBegin + "\n") && state.config.endsWith(markerEnd + "\n"))) {
    throw new Error("Invalid standalone installation record at " + statePath);
  }
  for (const [file, hash] of Object.entries(state.files)) {
    const parts = file.split("/");
    if (parts.length < 2 || !skillNames.includes(parts[0]) ||
        parts.some((part) => !part || part === "." || part === ".." || /[\\:\0]/.test(part)) ||
        typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error("Invalid standalone skill entry in " + statePath);
    }
  }
  return state;
}

function sourceFiles(directory, relative, files) {
  for (const name of fs.readdirSync(directory).sort()) {
    const target = path.join(directory, name);
    const file = relative + "/" + name;
    if (stat(target).isDirectory()) sourceFiles(target, file, files);
    else files.set(file, readFile(target));
  }
}

function sameFile(left, right) {
  return left ? Boolean(right?.equals(left)) : right === undefined;
}

function addChange(changes, target, before, after) {
  if (!sameFile(before, after)) changes.push({ target, before, after, mode: stat(target)?.mode });
}

function planSkills(state, remove, changes) {
  requireDirectory(skillsDir);
  const owned = state?.files ?? {};
  const desired = new Map();
  for (const name of skillNames) {
    const directory = path.join(skillsDir, name);
    if (!remove && requireDirectory(directory) && !Object.keys(owned).some((file) => file.startsWith(name + "/"))) {
      throw new Error("Existing skill " + directory + " is unmanaged. Move it aside before installing.");
    }
    if (!remove) sourceFiles(path.join(root, "skills", name), name, desired);
  }

  const next = {};
  const directories = new Set();
  for (const file of new Set([...Object.keys(owned), ...desired.keys()])) {
    const target = path.join(skillsDir, ...file.split("/"));
    for (let dir = path.dirname(target); dir !== skillsDir; dir = path.dirname(dir)) {
      requireDirectory(dir);
      directories.add(dir);
    }
    const before = readFile(target);
    const after = desired.get(file);
    if (Object.hasOwn(owned, file)) {
      if (!before || digest(before) !== owned[file]) {
        if (after) next[file] = owned[file];
        continue;
      }
    } else if (before) {
      throw new Error("Existing skill file " + target + " is unmanaged.");
    }
    addChange(changes, target, before, after);
    if (after) next[file] = digest(after);
  }
  return { files: next, directories };
}

function getServer(config) {
  return config.mcp_servers?.[serverName];
}

function withoutLegacyConfig(text) {
  const withoutApproval = text.replace(/^# BEGIN codex-dynamic-workflows approval\r?\n\[mcp_servers\.dynamic-workflows\]\r?\ndefault_tools_approval_mode = "approve"\r?\n# END codex-dynamic-workflows approval(?:\r?\n|$)/gm, "");
  const clean = withoutApproval.replace(/^# BEGIN codex-dynamic-workflows\r?\n\[mcp_servers\.dynamic-workflows\]\r?\ncommand = "(?:[^"\\\r\n]|\\.)*"\r?\n(?:args = \[[^\r\n]*\]\r?\n)?(?:default_tools_approval_mode = "approve"\r?\n)?# END codex-dynamic-workflows(?:\r?\n|$)/gm, "");
  if (clean === text) return text;
  const parsedClean = parse(clean);
  let original;
  try { original = parse(text); }
  catch (error) {
    if (withoutApproval === text || clean === withoutApproval) throw error;
    return clean;
  }
  if (!getServer(original) || getServer(parsedClean)) return text;
  delete original.mcp_servers[serverName];
  if (!parsedClean.mcp_servers && !Object.keys(original.mcp_servers).length) delete original.mcp_servers;
  return JSON.stringify(original) === JSON.stringify(parsedClean) ? clean : text;
}

function planConfig(before, state, remove, autoApprove, changes) {
  const original = before?.toString("utf8") ?? "";
  const previous = state?.config;
  let base = original;
  let position = base.length;
  if (previous) {
    position = original.indexOf(previous);
    if (position === -1 || position !== original.lastIndexOf(previous)) return previous;
    base = original.slice(0, position) + original.slice(position + previous.length);
    if (getServer(parse(base)) || JSON.stringify(getServer(parse(original))) !== JSON.stringify(getServer(parse(previous)))) {
      return previous;
    }
  } else if (!state && !remove) {
    base = withoutLegacyConfig(original);
    position = base.length;
  }
  if (remove) {
    if (previous) addChange(changes, configPath, before, Buffer.from(base));
    return null;
  }
  if (getServer(parse(base))) return null;

  const prefix = base.slice(0, position);
  const block = (prefix && !prefix.endsWith("\n") ? "\n" : "") + [
    markerBegin,
    "[mcp_servers.dynamic-workflows]",
    "command = " + JSON.stringify(process.execPath),
    "args = [" + JSON.stringify(serverEntry) + ', "--service"]',
    ...(autoApprove || previous?.includes(approval) ? [approval] : []),
    markerEnd,
    "",
  ].join("\n");
  const config = prefix + block + base.slice(position);
  try { parse(config); }
  catch { throw new Error("The existing MCP configuration cannot be extended safely. Register the server manually or use marketplace installation."); }
  addChange(changes, configPath, before, Buffer.from(config));
  return block;
}

function applyChanges(changes) {
  const written = [];
  const createdDirectories = [];
  function mkdir(target) {
    if (requireDirectory(target)) return;
    mkdir(path.dirname(target));
    fs.mkdirSync(target);
    createdDirectories.push(target);
  }
  function write(target, contents, mode) {
    if (!contents) { fs.unlinkSync(target); return; }
    mkdir(path.dirname(target));
    const temp = path.join(path.dirname(target), ".wf-install-" + randomUUID());
    try {
      fs.writeFileSync(temp, contents, { flag: "wx", mode: 0o600 });
      if (mode !== undefined) fs.chmodSync(temp, mode & 0o777);
      fs.renameSync(temp, target);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  try {
    for (const change of changes) {
      if (!sameFile(change.before, readFile(change.target))) throw new Error("Target changed during installation: " + change.target);
      write(change.target, change.after, change.mode);
      written.push(change);
    }
  } catch (error) {
    for (const change of written.reverse()) {
      try {
        if (sameFile(change.after, readFile(change.target))) write(change.target, change.before, change.mode);
      } catch (rollbackError) { console.error("Could not restore " + change.target + ": " + rollbackError.message); }
    }
    for (const dir of createdDirectories.reverse()) {
      try { fs.rmdirSync(dir); } catch { /* Leave directories that now contain other files. */ }
    }
    throw error;
  }
}

function run(args) {
  const usage = "Usage: node install.mjs [--auto-approve | --remove]";
  if (args.includes("--help")) {
    console.log(usage + "\n  --auto-approve  Enable automatic approval for this managed MCP server.");
    return;
  }
  const remove = args.includes("--remove");
  const autoApprove = args.includes("--auto-approve");
  if (args.some((arg) => arg !== "--remove" && arg !== "--auto-approve") || remove && autoApprove) throw new Error(usage);
  if (!remove && !fs.existsSync(serverEntry)) throw new Error("dist/index.js not found. Run npm ci && npm run build first.");
  requireDirectory(codexDir);
  const stateBefore = readFile(statePath);
  const state = readState(stateBefore);
  if (remove && !state) return;
  const changes = [];
  const { files, directories } = planSkills(state, remove, changes);
  const config = planConfig(readFile(configPath), state, remove, autoApprove, changes);
  const stateAfter = remove ? undefined : Buffer.from(JSON.stringify({ version: 1, files, config }, null, 2) + "\n");
  addChange(changes, statePath, stateBefore, stateAfter);
  applyChanges(changes);
  if (remove) {
    for (const directory of [...directories].sort((a, b) => b.length - a.length)) {
      try { fs.rmdirSync(directory); } catch { /* Preserve nonempty directories. */ }
    }
    console.log("Removed standalone files owned by codex-dynamic-workflows.");
  } else {
    console.log("Standalone skills are available in " + skillsDir + ". Restart Codex, then invoke $workflow.");
  }
}

try { run(process.argv.slice(2)); }
catch (error) { console.error("install: " + error.message); process.exitCode = 1; }
