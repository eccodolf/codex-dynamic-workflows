#!/usr/bin/env node
/**
 * Release a new version: bump the version (patch by default), rebuild the bundle,
 * run the full suite, commit dist + manifests, push. The plugin cache is keyed on the
 * version, so a bump is what makes `codex plugin marketplace upgrade` pick the change up.
 *
 *   node scripts/release.mjs            # patch
 *   node scripts/release.mjs minor
 *   node scripts/release.mjs major
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const bump = process.argv[2] ?? "patch";
if (!["patch", "minor", "major"].includes(bump)) {
  console.error(`usage: node scripts/release.mjs [patch|minor|major]`);
  process.exit(1);
}

function run(cmd, args, opts = {}) {
  // npm is npm.cmd on Windows: go through a shell for it
  return execFileSync(cmd, args, { cwd: root, stdio: "inherit", shell: cmd === "npm", ...opts });
}

const releaseFiles = ["package.json", "package-lock.json", "plugin.json", "dist"];
const releaseInputs = [...releaseFiles, "src", "scripts", "test", "tsconfig.json", "mcp.json"];
const capture = { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] };
const staged = run("git", ["diff", "--cached", "--name-only"], capture).trim();
if (staged) {
  console.error(`Resolve staged changes before releasing:\n${staged}`);
  process.exit(1);
}
const dirty = run("git", ["status", "--porcelain", "--untracked-files=all", "--", ...releaseInputs], capture).trim();
if (dirty) {
  console.error(`Commit or set aside changes to release inputs before releasing:\n${dirty}`);
  process.exit(1);
}

const pkgPath = path.join(root, "package.json");
const previous = JSON.parse(fs.readFileSync(pkgPath, "utf8")).version;
run("npm", ["version", bump, "--no-git-tag-version", "--ignore-scripts"]);
const next = JSON.parse(fs.readFileSync(pkgPath, "utf8")).version;
const pluginPath = path.join(root, "plugin.json");
const plugin = JSON.parse(fs.readFileSync(pluginPath, "utf8"));
plugin.version = next;
fs.writeFileSync(pluginPath, JSON.stringify(plugin, null, 2) + "\n", "utf8");
console.log(`version ${previous} → ${next}`);

run("npm", ["test"]);

run("git", ["add", "--", ...releaseFiles]);
run("git", ["commit", "--only", "-m", `release v${next}`, "--", ...releaseFiles]);
run("git", ["push"]);
console.log(`\nv${next} pushed. Refresh the marketplace:`);
console.log(`  codex plugin marketplace upgrade eccodolf && codex plugin add codex-dynamic-workflows@eccodolf`);
