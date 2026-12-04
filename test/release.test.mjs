import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "wf-release-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const dir = path.join(temp, "checkout");
  const remote = path.join(temp, "remote.git");
  for (const folder of ["scripts", "src", "dist"]) fs.mkdirSync(path.join(dir, folder), { recursive: true });
  const write = (file, content) => fs.writeFileSync(path.join(dir, file), content, "utf8");
  const read = (file) => fs.readFileSync(path.join(dir, file), "utf8");
  const readJson = (file) => JSON.parse(read(file));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" }).trim();
  const manifest = { name: "release-fixture", version: "1.2.3" };
  write("package.json", JSON.stringify({ ...manifest, scripts: { test: "node scripts/build.mjs" } }));
  write("package-lock.json", JSON.stringify({ ...manifest, lockfileVersion: 3, packages: { "": manifest } }));
  write("plugin.json", JSON.stringify(manifest));
  write("README.md", "Original notes\n");
  write("src/workflow.ts", "export const value = 1;\n");
  write("dist/index.js", "export const version = '1.2.3';\n");
  write("scripts/build.mjs", 'import fs from "node:fs";\nfs.writeFileSync("dist/index.js", fs.readFileSync("package.json"));\nif (process.env.WF_RELEASE_TEST_FAIL) process.exitCode = 1;\n');
  fs.copyFileSync(new URL("../scripts/release.mjs", import.meta.url), path.join(dir, "scripts", "release.mjs"));
  git("init");
  git("symbolic-ref", "HEAD", "refs/heads/main");
  git("config", "user.name", "Workflow release test");
  git("config", "user.email", "workflow-release@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("add", ".");
  git("commit", "-m", "fixture");
  git("init", "--bare", remote);
  git("remote", "add", "origin", remote);
  git("push", "-u", "origin", "main");
  return {
    git, write, read, readJson,
    release: (env) => spawnSync(process.execPath, ["scripts/release.mjs"], { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } }),
  };
}

test("release refuses staged changes and uncommitted build inputs before bumping the version", (t) => {
  const repo = fixture(t);
  const original = repo.git("rev-parse", "HEAD");
  repo.write("local-notes.md", "Local notes\n");
  repo.git("add", "local-notes.md");
  const staged = repo.release();
  assert.notEqual(staged.status, 0, staged.stdout);
  assert.match(staged.stderr, /staged/i);
  assert.equal(repo.git("diff", "--cached", "--name-only"), "local-notes.md");

  repo.git("restore", "--staged", "local-notes.md");
  repo.write("src/workflow.ts", "export const value = 2;\n");
  const dirty = repo.release();
  assert.notEqual(dirty.status, 0, dirty.stdout);
  assert.match(dirty.stderr, /release inputs/i);
  assert.equal(repo.readJson("package.json").version, "1.2.3");
  assert.equal(repo.git("rev-parse", "HEAD"), original);
  assert.equal(repo.git("rev-parse", "origin/main"), original);
});

test("release pushes only version manifests and dist, preserving unrelated working files", (t) => {
  const repo = fixture(t);
  repo.write("local-notes.md", "Local notes\n");
  repo.write("README.md", "A local edit\n");
  const result = repo.release();
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.deepEqual(repo.git("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").split(/\r?\n/), [
    "dist/index.js", "package-lock.json", "package.json", "plugin.json",
  ]);
  assert.equal(repo.git("status", "--porcelain"), "M README.md\n?? local-notes.md".trim());
  assert.equal(repo.git("rev-parse", "HEAD"), repo.git("rev-parse", "origin/main"));
  assert.equal(repo.readJson("package.json").version, "1.2.4");
  assert.equal(repo.readJson("package-lock.json").version, "1.2.4");
  assert.equal(repo.readJson("package-lock.json").packages[""].version, "1.2.4");
  assert.equal(repo.readJson("plugin.json").version, "1.2.4");
});

test("a failed release test preserves the checkout, index and HEAD and can be retried", (t) => {
  const repo = fixture(t);
  repo.write("local-notes.md", "Local notes\n");
  repo.write("README.md", "A local edit\n");
  const paths = ["package.json", "package-lock.json", "plugin.json", "dist/index.js", "README.md", "local-notes.md"];
  const original = paths.map(repo.read);
  const head = repo.git("rev-parse", "HEAD");
  const index = repo.git("write-tree");
  const status = repo.git("status", "--porcelain");
  const worktrees = repo.git("worktree", "list", "--porcelain");
  const failed = repo.release({ WF_RELEASE_TEST_FAIL: "1" });
  assert.notEqual(failed.status, 0, failed.stdout);
  assert.deepEqual(paths.map(repo.read), original);
  assert.equal(repo.git("status", "--porcelain"), status);
  assert.equal(repo.git("write-tree"), index);
  assert.equal(repo.git("rev-parse", "HEAD"), head);
  assert.equal(repo.git("rev-parse", "origin/main"), head);
  assert.equal(repo.git("worktree", "list", "--porcelain"), worktrees);

  const retried = repo.release();
  assert.equal(retried.status, 0, `${retried.stdout}\n${retried.stderr}`);
  assert.equal(repo.git("rev-parse", "HEAD^"), head);
  assert.equal(repo.git("rev-parse", "HEAD"), repo.git("rev-parse", "origin/main"));
  assert.equal(repo.readJson("package.json").version, "1.2.4");
  assert.equal(repo.git("status", "--porcelain"), status);
});

test("a failed push leaves one release commit and reports how to send it", (t) => {
  const repo = fixture(t);
  const head = repo.git("rev-parse", "HEAD");
  repo.git("remote", "set-url", "--push", "origin", "./missing-remote.git");
  const failed = repo.release();
  assert.notEqual(failed.status, 0, failed.stdout);
  const release = repo.git("rev-parse", "HEAD");
  assert.equal(repo.git("rev-parse", "HEAD^"), head);
  assert.equal(repo.git("rev-parse", "origin/main"), head);
  assert.match(failed.stderr, new RegExp(release));
  assert.match(failed.stderr, /git push/);
  assert.equal(repo.readJson("package.json").version, "1.2.4");
  assert.equal(repo.git("status", "--porcelain"), "");

  repo.git("config", "--unset", "remote.origin.pushurl");
  repo.git("push");
  assert.equal(repo.git("rev-parse", "origin/main"), release);
});
