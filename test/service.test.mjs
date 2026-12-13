import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { makeWorkspace, setupStub, stubLogPath, readStubCalls, waitFor, workflowFixture } from "./helpers.mjs";
import { rpcClient, rpcBody } from "./rpc.mjs";

test("the installed bridge survives disconnect, keeps live questions and isolates approval per client", async t => {
  const ws = makeWorkspace("wf-service");
  const home = path.join(ws, "home");
  const old = process.env.CODEX_BIN;
  const bin = setupStub(path.join(ws, "stub"));
  if (old === undefined) delete process.env.CODEX_BIN;
  else process.env.CODEX_BIN = old;
  const config = JSON.parse(fs.readFileSync("mcp.json", "utf8")).mcpServers["dynamic-workflows"];
  const [entry, ...args] = config.args;
  const clients = [];
  const connect = async () => {
    const client = await rpcClient(path.resolve(entry), { cwd: ws, args, env: {
      ...config.env, CODEX_HOME: home, CODEX_WF_ROOT: ws, CODEX_WF_DATA_DIR: "", CODEX_BIN: bin, WF_STUB_LOG: stubLogPath(ws),
    } });
    clients.push(client);
    return client;
  };
  const services = path.join(home, "dynamic-workflows", "services");
  const active = () => fs.existsSync(services) && fs.readdirSync(services).some(d => fs.existsSync(path.join(services, d, "key")));
  let id;
  t.after(async () => {
    if (active() && id) {
      const cleanup = await connect();
      await cleanup.call("workflow_stop", { run_id: id }).catch(() => {});
    }
    for (const c of clients) await c.close();
    await waitFor(() => !active());
    // The worker removes its key before Windows releases its working directory.
    await fs.promises.rm(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const a = await connect();
  const draft = rpcBody(await a.call("workflow_plan", { task: "summarize", model: "fixture" }));
  rpcBody(await a.call("workflow_allow_session", { run_id: draft.run_id, confirmation: draft.confirmation }));
  const run = rpcBody(await a.call("workflow_create", {
    script: workflowFixture('const x = await agent("owner").ask("SLOW first"); const answer = await agent("question").ask("ESCALATE " + x); await agent("last").ask("after pause"); return answer;'),
    sandbox: "read-only", world_commands: "deny", auto_confirm: true,
  }));
  id = run.run_id;
  const params = { run_id: id };
  await waitFor(() => readStubCalls(ws).length > 0);
  await a.close();
  await waitFor(() => readStubCalls(ws).length === 2);
  const b = await connect();
  assert.equal((await b.call("workflow_start", { run_id: draft.run_id, confirmation: draft.confirmation })).isError, true);
  const change = { ...params, max_concurrency: 1 };
  const proposal = rpcBody(await b.call("workflow_amend", change));
  const observer = await connect();
  assert.equal((await observer.call("workflow_amend", { ...change, confirmation: proposal.confirmation })).isError, true);
  await observer.close();
  let snapshot = rpcBody(await b.call("workflow_status", params));
  assert.equal(snapshot.execution, "local");
  for (let i = 0; i < 6 && !snapshot.questions.length; i++) {
    snapshot = rpcBody(await b.call("workflow_wait", { ...params, timeout_ms: 500 }));
  }
  assert.equal(rpcBody(await b.call("workflow_pause", params)).snapshot.pauseState, "paused");
  rpcBody(await b.call("workflow_answer_question", { question_id: snapshot.questions[0].id, answer: "continue" }));
  await b.close();
  // Cross the service's idle shutdown interval with only the paused queue keeping it alive.
  await new Promise(resolve => setTimeout(resolve, 3600));
  const c = await connect();
  snapshot = rpcBody(await c.call("workflow_status", params));
  assert.equal(snapshot.execution, "local");
  assert.equal(snapshot.pauseState, "paused");
  assert.equal(snapshot.questions.length, 0);
  assert.equal(readStubCalls(ws).length, 2);
  snapshot = rpcBody(await c.call("workflow_resume", params)).snapshot;
  for (let i = 0; i < 12 && snapshot.status === "running"; i++) {
    snapshot = rpcBody(await c.call("workflow_wait", { ...params, timeout_ms: 500 }));
  }
  assert.equal(snapshot.status, "completed");
  assert.equal(snapshot.result, "continue");
  assert.equal(snapshot.replayedAsks, 0);
  assert.equal(readStubCalls(ws).length, 3);
  id = undefined;
  await c.close();
  await waitFor(() => !active());
});
