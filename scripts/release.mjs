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
import * as os from "node:os";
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
function checkReleaseInputs() {
  const staged = run("git", ["diff", "--cached", "--name-only"], capture).trim();
  if (staged) {
    console.error(`Resolve staged changes before releasing:\n${staged}`);
    process.exit(1);
  }
  const dirty = run("git", ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all", "--", ...releaseInputs], capture).trim();
  if (dirty) {
    console.error(`Commit or set aside changes to release inputs before releasing:\n${dirty}`);
    process.exit(1);
  }
}

checkReleaseInputs();
const branch = run("git", ["branch", "--show-current"], capture).trim();
if (!branch) {
  console.error("Check out a branch before releasing.");
  process.exit(1);
}
const base = run("git", ["rev-parse", "HEAD"], capture).trim();
const worktree = fs.mkdtempSync(path.join(os.tmpdir(), "wf-release-"));
const isolated = { cwd: worktree };
let next;
let release;
try {
  run("git", ["worktree", "add", "--detach", worktree, base]);
  const pkgPath = path.join(worktree, "package.json");
  const previous = JSON.parse(fs.readFileSync(pkgPath, "utf8")).version;
  run("npm", ["version", bump, "--no-git-tag-version", "--ignore-scripts"], isolated);
  next = JSON.parse(fs.readFileSync(pkgPath, "utf8")).version;
  const pluginPath = path.join(worktree, "plugin.json");
  const plugin = JSON.parse(fs.readFileSync(pluginPath, "utf8"));
  plugin.version = next;
  fs.writeFileSync(pluginPath, JSON.stringify(plugin, null, 2) + "\n", "utf8");
  console.log(`version ${previous} → ${next}`);

  run("npm", ["ci"], isolated);
  run("npm", ["test"], isolated);
  run("git", ["add", "--", ...releaseFiles], isolated);
  run("git", ["commit", "--only", "-m", `release v${next}`, "--", ...releaseFiles], isolated);
  release = run("git", ["rev-parse", "HEAD"], { ...capture, ...isolated }).trim();
} finally {
  if (fs.existsSync(path.join(worktree, ".git"))) {
    run("git", ["worktree", "remove", "--force", worktree]);
  } else if (fs.existsSync(worktree)) {
    fs.rmdirSync(worktree);
  }
}

if (run("git", ["branch", "--show-current"], capture).trim() !== branch ||
    run("git", ["rev-parse", "HEAD"], capture).trim() !== base) {
  console.error(`The checkout moved during testing. Release commit ${release} was built from ${base}.`);
  process.exit(1);
}
checkReleaseInputs();
run("git", ["merge", "--ff-only", release]);
try {
  run("git", ["push"]);
  console.log(`\nv${next} pushed. Refresh the marketplace:`);
  console.log(`  codex plugin marketplace upgrade eccodolf && codex plugin add codex-dynamic-workflows@eccodolf`);
} catch {
  console.error(`Push failed. Release commit ${release} is on ${branch}. Fix the push error and retry from this branch:\n  git push`);
  process.exitCode = 1;
}
