import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { makeWorkspace, waitFor, workflowFixture } from "./helpers.mjs";

function fixture(t) {
  const root = makeWorkspace("wf-amend-recovery");
  const workspace = path.join(root, "src");
  const options = { runsRoot: path.join(root, "history") };
  const engines = [new Engine(workspace, options)];
  t.after(() => {
    for (const engine of engines) {
      for (const run of engine.runs.values()) {
        if (run.isLive()) run.stop("test cleanup");
        run.journal.close();
      }
    }
    const resolved = fs.realpathSync(root);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(resolved), /^wf-amend-recovery-/);
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  return {
    engine: engines[0],
    reopen() {
      const engine = new Engine(workspace, options);
      engines.push(engine);
      return engine;
    },
  };
}

for (const isolation of [undefined, "worktree"]) test("an approved amendment remains resumable when the predecessor metadata write fails (" + (isolation ?? "shared") + ")", async (t) => {
  const { engine, reopen } = fixture(t);
  if (isolation) {
    const git = (...args) => execFileSync("git", args, { cwd: engine.workspace, windowsHide: true, stdio: "pipe" });
    git("init", "-q");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "commit", "-qm", "base");
  }
  const predecessor = engine.createRun({ isolation, name: "old", script: workflowFixture('return await hole<number>("gate", "wait");') });
  const execution = predecessor.startExecution();
  await waitFor(() => predecessor.meta.status === "waiting_holes");
  const saveMeta = predecessor.saveMeta.bind(predecessor);
  t.mock.method(predecessor, "saveMeta", () => {
    predecessor.saveMeta = saveMeta;
    throw new Error("simulated predecessor metadata write failure");
  });

  assert.throws(() => engine.amendRun(predecessor, { name: "new", script: workflowFixture("return 42;") }), /simulated predecessor metadata write failure/);
  await execution;

  const restarted = reopen();
  const entries = restarted.listRuns();
  const loaded = restarted.getRun(predecessor.id);
  try {
    assert.equal(loaded.meta.status, "superseded");
    assert.throws(() => loaded.resume(), /superseded/);
    assert.throws(() => restarted.amendRun(loaded, { name: "unintended" }), /superseded/);
    const successorEntry = entries.find(({ id }) => id === loaded.meta.supersededBy);
    assert.equal(successorEntry?.meta.name, "new");
    assert.equal(entries.find(({ id }) => id === predecessor.id)?.meta.status, "superseded");

    const successor = restarted.getRun(successorEntry.id);
    assert.equal(successor.meta.isolation, isolation);
    assert.equal(successor.meta.startedAt, undefined);
    assert.equal(successor.meta.supersedes, predecessor.id);
    assert.equal(successor.snapshot().execution, "interrupted");
    successor.resume();
    await waitFor(() => successor.meta.status === "completed");
    assert.equal(successor.snapshot().result, 42);
  } finally {
    loaded.journal.close();
  }
});

test("a candidate whose amendment was never committed cannot be read or started", async (t) => {
  const { engine, reopen } = fixture(t);
  const predecessor = engine.createRun({ name: "original", script: workflowFixture("return 1;") });
  await predecessor.startExecution();
  const marker = path.join(predecessor.dir, "amend-successor");
  const rename = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (to === marker) throw new Error("simulated amendment commit failure");
      rename(from, to);
    };
    syncBuiltinESMExports();
    assert.throws(() => engine.amendRun(predecessor, { name: "uncommitted", script: workflowFixture("return 2;") }), /simulated amendment commit failure/);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }

  const candidate = fs.readdirSync(engine.runsDir()).find((id) => id !== predecessor.id);
  assert.ok(candidate, "the failure occurred after preparing the candidate");
  const restarted = reopen();
  assert.deepEqual(restarted.listRuns().map(({ id, meta }) => [id, meta.status]), [[predecessor.id, "completed"]]);
  assert.throws(() => restarted.getRun(candidate), /no workflow run/);
  assert.throws(() => engine.getRun(candidate), /no workflow run/);

  const successor = engine.amendRun(predecessor, { name: "retry", script: workflowFixture("return 3;") });
  await waitFor(() => successor.meta.status === "completed");
  assert.equal(successor.snapshot().result, 3);
  assert.throws(() => restarted.getRun(candidate), /no workflow run/);
});
