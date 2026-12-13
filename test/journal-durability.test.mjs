import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { Engine } from "../dist/engine.js";
import { Journal } from "../dist/journal.js";
import { makeWorkspace, readStubCalls, setupStub, stubLogPath, waitFor, workflowFixture } from "./helpers.mjs";
import { rpcBody, rpcClient } from "./rpc.mjs";

test("killing the host after an edit cannot dispatch the writer again", async (t) => {
  const ws = makeWorkspace("wf-crash-write");
  const previous = process.env.CODEX_BIN;
  const env = {
    CODEX_WF_ROOT: ws, CODEX_WF_DATA_DIR: path.join(ws, ".codex-workflow"), CODEX_HOME: path.join(ws, "home"),
    TEMP: ws, TMP: ws, TMPDIR: ws,
    CODEX_BIN: setupStub(path.join(ws, "stub")), WF_STUB_LOG: stubLogPath(ws), CODEX_WF_MODE: "explicit",
  };
  if (previous === undefined) delete process.env.CODEX_BIN;
  else process.env.CODEX_BIN = previous;
  const connect = () => rpcClient(path.resolve("dist/index.js"), { env });
  const owner = await connect();
  let next;
  t.after(async () => {
    await owner.close();
    await next?.close();
    await fs.promises.rm(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const { run_id } = rpcBody(await owner.call("workflow_create", {
    name: "crash", script: workflowFixture('return await agent("writer").ask("WRITE_THEN_WAIT");'),
    sandbox: "workspace-write",
  }));
  rpcBody(await owner.call("workflow_start", { run_id }));
  const edits = path.join(ws, "writes.txt");
  await waitFor(() => fs.existsSync(edits));
  assert.equal(new Engine(ws).getRun(run_id).snapshot().writeOutcome, undefined, "another live owner is still working");
  assert.equal(rpcBody(await owner.call("workflow_pause", { run_id })).snapshot.pauseState, "pausing");
  await owner.close();
  fs.writeFileSync(path.join(ws, "release-reply"), "");

  next = await connect();
  const snapshot = rpcBody(await next.call("workflow_status", { run_id }));
  assert.equal(snapshot.execution, "interrupted");
  assert.equal(snapshot.writeOutcome, "unknown");
  assert.match(snapshot.warnings.join(" "), /check|verify/i);
  for (const name of ["workflow_resume", "workflow_amend"]) {
    const result = await next.call(name, { run_id });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /unknown.*workflow_rerun/i);
  }
  rpcBody(await next.call("workflow_stop", { run_id }));
  const draft = rpcBody(await next.call("workflow_rerun", { run_id }));
  assert.ok(draft.confirmation);
  assert.equal(readStubCalls(ws).length, 1);
  assert.equal(fs.readFileSync(edits, "utf8"), "edit\n");
});

test("failure to launch a correction cannot clear a prior writable turn", (t) => {
  const ws = makeWorkspace("wf-correction-journal");
  const journal = new Journal(ws);
  t.after(() => { journal.close(); fs.rmSync(ws, { recursive: true, force: true }); });
  const marker = { key: "key", askId: "writer", executionId: "current" };
  journal.append({ k: "ask_started", ...marker, attempt: 1 });
  journal.append({ k: "ask_finished", ...marker, attempt: 1, needsCorrection: true });
  journal.append({ k: "ask_started", ...marker, attempt: 2 });
  journal.append({ k: "ask_finished", ...marker, attempt: 2 });
  assert.ok(new Journal(ws, true).unfinishedWrite);
});

test("only the matching writable attempt can settle or enter the amendment cache", (t) => {
  const ws = makeWorkspace("wf-write-journal");
  const journal = new Journal(ws);
  t.after(() => { journal.close(); fs.rmSync(ws, { recursive: true, force: true }); });
  const marker = { k: "ask_started", key: "key", askId: "writer", attempt: 2, executionId: "current" };
  const answer = { ...marker, k: "ask", agent: "writer", seq: 1, prompt: "edit", result: "done", tokens: 10 };
  journal.append(marker);
  journal.append(marker);
  journal.append({ ...answer, attempt: 1 });
  journal.append({ ...answer, executionId: "abandoned" });
  journal.append({ ...answer, askId: "other" });
  assert.ok(journal.unfinishedWrite);
  assert.equal(journal.get(marker.key), undefined);
  journal.append(answer);
  journal.append({ ...answer, result: "duplicate" });
  journal.append(marker);
  const reopened = new Journal(ws, true);
  assert.equal(reopened.unfinishedWrite, undefined);
  assert.equal(reopened.all().filter((e) => e.k === "ask").length, 1);
  assert.deepEqual(reopened.get(marker.key), answer);
  assert.deepEqual(Journal.loadCache(ws).get(marker.key), answer);
});

test("the apply intent and outcome are each synced before returning", () => {
  const workspace = makeWorkspace("wf-sync-apply");
  const journal = new Journal(workspace);
  const sync = fs.fsyncSync;
  const records = [];
  try {
    fs.fsyncSync = fd => {
      sync(fd);
      records.push(new Journal(workspace, true).all().at(-1).k);
    };
    syncBuiltinESMExports();
    journal.append({ k: "apply_started", digest: "a" });
    journal.append({ k: "apply_finished", digest: "a", outcome: "applied" });
    assert.deepEqual(records, ["apply_started", "apply_finished"]);
  } finally {
    fs.fsyncSync = sync;
    syncBuiltinESMExports();
    journal.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

const intent = { k: "run_started", key: "attempt", inputHash: "input", cmd: "test", args: ["проверка"] };
test("the complete command intent reaches storage through short writes", () => {
  const workspace = makeWorkspace("wf-short-journal");
  const journal = new Journal(workspace);
  const write = fs.writeSync;
  let writes = 0;
  try {
    fs.writeSync = (fd, buffer, ...options) => {
      if (++writes !== 1) return write(fd, buffer, ...options);
      if (typeof buffer === "string") return write(fd, buffer.slice(0, Math.floor(buffer.length / 2)), ...options);
      const [offset, length] = options;
      return write(fd, buffer, offset, Math.floor(length / 2));
    };
    syncBuiltinESMExports();
    journal.append(intent);
    journal.close();
    assert.deepEqual(new Journal(workspace).get(intent.key), intent);
  } finally {
    fs.writeSync = write;
    syncBuiltinESMExports();
    journal.close();
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
