import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { Engine } from "../dist/engine.js";
import { Store } from "../dist/store.js";
import { callTool } from "../dist/tools.js";
import { makeWorkspace } from "./helpers.mjs";

test("the workflow facade returns structured Git and grep data", async () => {
  const workspace = makeWorkspace("wf-git-facade");
  const git = (...args) => execFileSync("git", args, { cwd: workspace, stdio: "pipe" });
  try {
    git("init");
    git("config", "user.email", "workflow-test@example.invalid");
    git("config", "user.name", "Workflow Test");
    fs.writeFileSync(path.join(workspace, "old name.md"), "# Original\n");
    git("add", "old name.md");
    git("commit", "-m", "Initial workflow fixture");
    git("mv", "old name.md", "новое имя.md");
    fs.appendFileSync(path.join(workspace, "новое имя.md"), "workflow target\n");

    const ctx = { engine: new Engine(workspace), store: new Store(workspace) };
    const response = await callTool(ctx, "workflow_eval_snippet", {
      code: `
        return {
          status: await git.status(),
          diff: await git.diff("HEAD"),
          log: await git.log({ limit: 1 }),
          grep: await files.grepMatches("workflow target", "*.md")
        };
      `,
    });
    assert.equal(response.isError, undefined, response.text);
    const { compiled, result } = JSON.parse(response.text);
    assert.equal(compiled, true, response.text);
    assert.deepEqual(result.status.find((item) => item.path === "новое имя.md"), {
      staged: "R", working: "M", path: "новое имя.md", originalPath: "old name.md",
    });
    assert.match(result.diff, /\+workflow target/);
    assert.equal(result.log.length, 1);
    assert.equal(result.log[0].subject, "Initial workflow fixture");
    assert.deepEqual(result.grep, [{ path: "новое имя.md", line: 2, text: "workflow target" }]);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
