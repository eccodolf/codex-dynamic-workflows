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

const root = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const bump = process.argv[2] ?? "patch";
if (!["patch", "minor", "major"].includes(bump)) {
  console.error(`usage: node scripts/release.mjs [patch|minor|major]`);
  process.exit(1);
}

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { cwd: root, stdio: "inherit", ...opts });
}

const pkgPath = path.join(root, "package.json");
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
const [major, minor, patch] = pkg.version.split(".").map(Number);
const next = bump === "major" ? `${major + 1}.0.0` : bump === "minor" ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;

pkg.version = next;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
const pluginPath = path.join(root, "plugin.json");
const plugin = JSON.parse(fs.readFileSync(pluginPath, "utf8"));
plugin.version = next;
fs.writeFileSync(pluginPath, JSON.stringify(plugin, null, 2) + "\n", "utf8");
console.log(`version ${pkg.version} → ${next}`);

run("npm", ["test"]);

run("git", ["add", "-A"]);
run("git", ["commit", "-m", `release v${next}`]);
run("git", ["push"]);
console.log(`\nv${next} pushed. Refresh the marketplace:`);
console.log(`  codex plugin marketplace upgrade eccodolf && codex plugin add codex-dynamic-workflows@eccodolf`);
