import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { Engine } from "../dist/engine.js";
import { makeWorkspace, setupStub, stubLogPath, readStubCalls, waitFor, waitRun, workflowFixture } from "./helpers.mjs";

test("amendment reuses equivalent writes and invalidates a changed or removed scope", async () => {
  const workspace = makeWorkspace("wf-cache-writes");
  try {
    setupStub(path.join(workspace, ".stub"));
    process.env.WF_STUB_LOG = stubLogPath(workspace);
    const engine = new Engine(workspace);
    const script = writes => workflowFixture(`return await agent("writer", ${JSON.stringify({ writes })}).ask("edit");`);
    let run = engine.createRun({ name:"scopes", script:script(["src"]) });
    await run.startExecution();
    assert.equal(run.meta.status, "completed", JSON.stringify(run.error));
    for (const [writes, replayed] of [[["./src/"], 1], [["docs"], 0], [undefined, 0]]) {
      run = engine.amendRun(run, { script:script(writes) });
      assert.equal(await waitRun(run), "completed");
      assert.equal(run.snapshot().replayedAsks, replayed);
    }
    assert.equal(readStubCalls(workspace).length, 3);
  } finally {
    delete process.env.WF_STUB_LOG;
    fs.rmSync(workspace, { recursive:true, force:true, maxRetries:5, retryDelay:200 });
  }
});

test("amend invalidates context when a Git worktree changed and reuses an unchanged revision", async () => {
  const workspace = makeWorkspace("wf-cache-context");
  try {
    setupStub(path.join(workspace, ".stub"));
    process.env.WF_STUB_LOG = stubLogPath(workspace);
    execFileSync("git", ["init"], { cwd: workspace, stdio: "pipe" });
    fs.writeFileSync(path.join(workspace, ".gitignore"), ".stub/\n.codex-workflow/\nstub-calls.jsonl\n");
    const engine = new Engine(workspace);
    const original = engine.createRun({ name: "cached context", script: workflowFixture('return await agent("review").ask("read-context");') });
    await original.startExecution();
    assert.equal(original.meta.status, "completed");
    fs.writeFileSync(path.join(workspace, "src", "a.ts"), "export const a = 2;\n");
    const edited = engine.amendRun(original, { name: "dirty-context" });
    await waitFor(() => edited.meta.status === "completed" && !edited.isLive());
    assert.equal(edited.snapshot().replayedAsks, 0);
    const same = engine.amendRun(edited, { name: "same-context" });
    await waitFor(() => same.meta.status === "completed" && !same.isLive());
    assert.equal(same.snapshot().replayedAsks, 1);
    assert.equal(readStubCalls(workspace).length, 2);
  } finally {
    delete process.env.WF_STUB_LOG;
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
