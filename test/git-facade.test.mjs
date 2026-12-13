import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { Engine } from "../dist/engine.js";
import { Store } from "../dist/store.js";
import { callTool } from "../dist/tools.js";
import { makeWorkspace, workflowFixture } from "./helpers.mjs";

test("agent writes are normalized in the draft and cannot escape through a link or computed path", async () => {
  const workspace = makeWorkspace("wf-write-declarations");
  try {
    const ctx = { engine:new Engine(workspace), store:new Store(workspace) };
    const script = writes => workflowFixture(`return await agent("writer", { writes:${writes} }).ask("edit");`);
    const response = await callTool(ctx, "workflow_create", { script:script('["src/./a.ts", "src/a.ts", "src/../New/File"]') });
    const draft = JSON.parse(response.text);
    assert.equal(draft.compiled, true, response.text);
    assert.deepEqual(draft.summary.writes, [{ agent:"writer", paths:["New/File", "src/a.ts"] }]);
    fs.symlinkSync(path.dirname(workspace), path.join(workspace, "outside"), "junction");
    fs.symlinkSync(path.join(workspace, "src"), path.join(workspace, "alias"), "junction");
    const { normalizeWrites, pathsOverlap } = await import("../dist/write-queue.js");
    assert.equal(pathsOverlap("src", "src/a.ts"), true);
    assert.equal(pathsOverlap("src/a.ts", "src"), true);
    assert.equal(pathsOverlap("src", "src2"), false);
    assert.equal(pathsOverlap("Src", "src"), process.platform === "win32");
    assert.equal(pathsOverlap(".", "a"), true);
    assert.deepEqual(normalizeWrites(workspace, ["alias/new/file"]), ["src/new/file"]);
    for (const paths of [[], [""], [42], ["../out"], ["C:\\out"], ["/out"], ["outside/new/file"], ["outside/../src"]]) {
      assert.throws(() => normalizeWrites(workspace, paths), /writes|escapes/);
    }
    const bad = await callTool(ctx, "workflow_create", { script:script('["outside/file"]') });
    assert.match(bad.text, /escapes/);
    assert.equal(ctx.engine.listRuns().length, 1, "invalid declarations leave no prepared run");
    const dynamic = script("[String(args.file)]");
    const preview = await callTool(ctx, "workflow_create", { script:dynamic });
    assert.deepEqual(JSON.parse(preview.text).summary.writes, [{agent:"writer", paths:null}]);
    const aliased = await callTool(ctx, "workflow_create", { script: `
      const make = agent;
      const options = { writes: ["first"] };
      options.writes = ["second"];
      const pair: [string, { writes: string[] }] = ["spread", { writes: ["src"] }];
      const legacy: [string, { system: string }] = ["legacy", { system: "review" }];
      return await Promise.all([make("direct", { writes: ["src"] }).ask("edit"), agent("indirect", options).ask("edit"),
        agent(...pair).ask("edit"), agent(...legacy).ask("review")]);
    ` });
    assert.deepEqual(JSON.parse(aliased.text).summary.writes, [
      { agent: "direct", paths: ["src"] },
      { agent: "indirect", paths: null },
      { agent: "(dynamic)", paths: null },
    ]);
    const run = ctx.engine.createRun({ name:"dynamic", script:dynamic, args:{ file:"../not-here" } });
    await run.startExecution();
    assert.equal(run.meta.status, "errored");
    assert.match(JSON.stringify(run.error), /escapes/);
  } finally {
    fs.rmSync(workspace, { recursive:true, force:true, maxRetries:5, retryDelay:200 });
  }
});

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
