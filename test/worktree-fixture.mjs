import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { Store } from "../dist/store.js";
import { callTool } from "../dist/tools.js";
import { setupStub, stubLogPath } from "./helpers.mjs";

export function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" }).trim();
}

export function repo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf writers "));
  const workspace = path.join(root, "main checkout");
  fs.mkdirSync(workspace);
  setupStub(root);
  process.env.WF_STUB_LOG = stubLogPath(root);
  git(workspace, "init", "-q");
  git(workspace, "config", "user.name", "Fixture");
  git(workspace, "config", "user.email", "fixture@example.org");
  fs.writeFileSync(path.join(workspace, "release-reply"), "ready");
  git(workspace, "add", ".");
  git(workspace, "commit", "-qm", "base");
  const baseHead = git(workspace, "rev-parse", "HEAD");
  const runsRoot = path.join(root, "private runs");
  const engine = new Engine(workspace, { runsRoot });
  const ctx = { engine, store: new Store(workspace) };
  t.after(async () => {
    await ctx.viewer?.close();
    for (const run of engine.runs.values()) run.journal.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  async function invoke(name, input) {
    const result = await callTool(ctx, name, input);
    assert.equal(result.isError, undefined, result.text);
    return JSON.parse(result.text);
  }
  return { root, workspace, baseHead, runsRoot, ctx, invoke };
}

export const isolation = { isolation: "worktree", sandbox: "workspace-write" };
