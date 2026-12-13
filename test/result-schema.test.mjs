import { workflowFixture } from "./helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { compileWorkflow } from "../dist/compiler.js";

const compile = (source) => compileWorkflow("result-schema.ts", workflowFixture(source), "run");

function contract(compiled, type) {
  assert.equal(compiled.ok, true, JSON.stringify(compiled.diagnostics));
  const result = compiled.resultSchemas?.[type];
  assert.ok(result, `missing result contract for ${type}`);
  return result;
}

test("a recursive result contract checks nested arrays, tuples, optionals and literals", async () => {
  const compiled = compile(`
interface Entry {
  state: "ok" | "failed";
  pair: [string, number?];
  children?: Entry[];
}
return await agent("reviewer").ask<Entry>("review");
`);
  const { schema } = contract(compiled, "Entry");
  const { validateResult } = await import("../dist/result-schema.js");
  const value = { state: "ok", pair: ["root"], children: [{ state: "failed", pair: ["child", 1] }] };
  assert.equal(validateResult(value, schema), undefined);
  assert.match(validateResult({ ...value, children: [{ state: "failed", pair: ["child", "1"] }] }, schema), /\$\.children\[0\]\.pair\[1\].*number/);
  assert.match(validateResult({ ...value, children: [{ state: "wrong", pair: ["child"] }] }, schema), /\$\.children\[0\]\.state/);
  assert.match(validateResult({ ...value, children: [{ state: "ok" }] }, schema), /\$\.children\[0\]\.pair.*required/);
});

test("TypeScript generics, enum members and primitives produce distinct contracts", async () => {
  const compiled = compile(`
enum Status { Accepted = "accepted", Rejected = "rejected" }
interface Box<T> { value: T }
const a = await agent("a").ask<Box<Status>>("status");
const b = await agent("b").ask<Box<number>>("number");
const c = await agent("c").ask<boolean>("approved");
return [a, b, c];
`);
  const status = contract(compiled, "Box<Status>");
  const number = contract(compiled, "Box<number>");
  const flag = contract(compiled, "boolean");
  const { validateResult } = await import("../dist/result-schema.js");
  assert.notEqual(status.digest, number.digest);
  assert.equal(validateResult({ value: "accepted" }, status.schema), undefined);
  assert.match(validateResult({ value: "unknown" }, status.schema), /\$\.value/);
  assert.equal(validateResult({ value: 42 }, number.schema), undefined);
  assert.match(validateResult({ value: "42" }, number.schema), /\$\.value.*number/);
  assert.equal(validateResult(true, flag.schema), undefined);
  assert.match(validateResult("true", flag.schema), /\$.*boolean/);
});

test("contract digests track structural changes rather than property or union order", () => {
  const make = (fields) => contract(compile(`interface Result { ${fields} } return await agent().ask<Result>("reply");`), "Result");
  const first = make('kind: "left" | "right"; level?: number;');
  const reordered = make('level?: number; kind: "right" | "left";');
  const changed = make('level?: string; kind: "left" | "right";');
  assert.equal(first.digest, reordered.digest);
  assert.notEqual(first.digest, changed.digest);
});

test("an unsupported result type produces a compile diagnostic at the typed ask", () => {
  const result = compile(`interface Invalid { wait: Promise<string> }
return await agent().ask<Invalid>("reply");`);
  assert.equal(result.ok, false);
  assert.ok(result.diagnostics.some((entry) => entry.line === 2 && /ask<Invalid>.*\$\.wait.*Promise/.test(entry.message)), JSON.stringify(result.diagnostics));
});

test("resume validates compatible legacy typed results before reusing them", async (t) => {
  const { Engine } = await import("../dist/engine.js");
  const { sha256 } = await import("../dist/util.js");
  const { makeWorkspace } = await import("./helpers.mjs");
  const path = await import("node:path");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const workspace = makeWorkspace("wf-legacy-result");
  const engine = new Engine(workspace);
  t.after(() => {
    for (const run of engine.runs.values()) run.journal.close();
    const resolved = fs.realpathSync(workspace);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(resolved), /^wf-legacy-result-/);
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  for (const result of [{ nested: { count: 2 } }, { nested: { count: "invalid" } }]) {
    const run = engine.createRun({
      name: "legacy typed result",
      script: workflowFixture('interface Result { nested: { count: number } } return (await agent("reviewer").ask<Result>("review")).nested.count;'),
    });
    const key = "a|reviewer|1|" + sha256(JSON.stringify(["review", "", "", "Result"]));
    run.journal.append({ k: "ask", key, agent: "reviewer", seq: 1, prompt: "review", typeName: "Result", result });
    await run.startExecution();

    if (typeof result.nested.count === "number") {
      assert.equal(run.meta.status, "completed");
      assert.equal(run.snapshot().result, 2);
    } else {
      assert.equal(run.meta.status, "errored");
      assert.match(run.snapshot().error.message, /recorded.*\$\.nested\.count.*number/);
    }
    assert.equal(run.journal.all().filter((entry) => entry.k === "ask").length, 1);
  }
});

async function askFixture(t) {
  const { Engine } = await import("../dist/engine.js");
  const { setupStub, makeWorkspace, readStubCalls, stubLogPath, waitFor } = await import("./helpers.mjs");
  const path = await import("node:path");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const workspace = makeWorkspace("wf-schema-ask");
  const engine = new Engine(workspace);
  const oldBin = process.env.CODEX_BIN;
  const oldLog = process.env.WF_STUB_LOG;
  process.env.WF_STUB_LOG = stubLogPath(workspace);
  const stub = path.join(workspace, "stub");
  setupStub(stub);
  const implementation = path.join(stub, "codex-stub.mjs");
  const original = fs.readFileSync(implementation, "utf8");
  const anchor = 'if (outFile && !stdin.includes("NOREPLY"))';
  assert.ok(original.includes(anchor));
  fs.writeFileSync(implementation, original.replace(anchor, `
if (stdin.includes("SCHEMA_BAD_PRIMARY")) {
  reply = JSON.stringify({ nested: { count: stdin.includes("Reply again") ? 7 : "invalid" } });
}
if (stdin.includes("SCHEMA_BAD_CORRECTION")) {
  reply = stdin.includes("Reply again") ? JSON.stringify({ nested: { count: "invalid" } }) : "not JSON";
}
if (stdin.includes("SCHEMA_QUESTION") && stdin.includes("Use both")) {
  reply = JSON.stringify({ options: ["a", "b"] });
} else if (stdin.includes("SCHEMA_QUESTION") && stdin.includes("Reply again")) {
  reply = JSON.stringify({ escalate: true, question: "Which options?", evidence: "two choices" });
}
` + anchor), "utf8");
  t.after(() => {
    if (oldBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = oldBin;
    if (oldLog === undefined) delete process.env.WF_STUB_LOG;
    else process.env.WF_STUB_LOG = oldLog;
    for (const run of engine.runs.values()) run.journal.close();
    const resolved = fs.realpathSync(workspace);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(resolved), /^wf-schema-ask-/);
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  async function run(script) {
    const execution = engine.createRun({ name: "schema ask", script: workflowFixture(script) });
    await execution.startExecution();
    return execution;
  }

  return { engine, run, calls: () => readStubCalls(workspace), waitFor };
}

test("a replacement reply must satisfy the same nested schema as the first reply", async (t) => {
  const fixture = await askFixture(t);
  const run = await fixture.run(`
interface Output { nested: { count: number } }
return await agent("reviewer").ask<Output>("SCHEMA_BAD_CORRECTION");
`);
  assert.equal(run.meta.status, "errored");
  assert.match(run.snapshot().error.message, /\$\.nested\.count.*number/);
  assert.equal(run.journal.all().filter((entry) => entry.k === "ask").length, 0);
  assert.equal(fixture.calls().length, 2);
});

test("a question on a typed retry parks the ask and records both attempts", async (t) => {
  const fixture = await askFixture(t);
  const run = fixture.engine.createRun({
    name: "retry question",
    script: workflowFixture('interface Research { options: string[] } return await agent("reader").ask<Research>("SCHEMA_QUESTION");'),
  });
  const done = run.startExecution();
  await fixture.waitFor(() => run.questionsPending.size === 1 || run.meta.status === "errored");
  const [question] = run.questionsPending.values();
  assert.equal(question?.question, "Which options?", JSON.stringify(run.snapshot().error));
  assert.equal(question.evidence, "two choices");
  run.answerQuestion(question.id, "Use both");
  await done;
  assert.deepEqual(run.snapshot().result, { options: ["a", "b"] });
  assert.equal(fixture.calls().length, 3);
  assert.equal(fixture.calls().at(-1).resumed, true);
  assert.equal(run.journal.all().find((entry) => entry.k === "ask").tokens, 3702);
});

test("a typed clarification survives a stop after the human answer and before dispatch", async t => {
  const fixture = await askFixture(t);
  const run = fixture.engine.createRun({
    name: "clarification recovery",
    script: workflowFixture('interface Verdict { approved: boolean; feedback: string } return await agent("reviewer").ask<Verdict>("ESCALATE threshold");'),
  });
  const first = run.startExecution();
  await fixture.waitFor(() => run.questionsPending.size === 1);
  run.answerQuestion([...run.questionsPending.keys()][0], "Use 94.");
  run.stop("disconnect");
  await first;
  run.resume();
  await fixture.waitFor(() => !run.isLive());
  assert.equal(run.meta.status, "completed");
  assert.equal(run.snapshot().result.approved, true);
  assert.equal(fixture.calls().length, 2);
  assert.match(fixture.calls().at(-1).prompt, /Use 94/);
  const next = fixture.engine.amendRun(run, { name: "replay" });
  await fixture.waitFor(() => !next.isLive());
  assert.equal(next.snapshot().result.approved, true);
  assert.equal(fixture.calls().length, 2);
});

test("a nested mismatch in a generic result triggers a corrective ask", async (t) => {
  const fixture = await askFixture(t);
  const run = await fixture.run(`
interface Output<T> { nested: { count: T } }
return (await agent("reviewer").ask<Output<number>>("SCHEMA_BAD_PRIMARY")).nested.count;
`);
  assert.equal(run.meta.status, "completed");
  assert.equal(run.snapshot().result, 7);
  assert.equal(fixture.calls().length, 2);
});

test("amend reconstructs the shared prefix without resuming discarded Codex turns", async (t) => {
  const fixture = await askFixture(t);
  const original = 'const a = agent("a"); await a.ask("first"); return await a.ask("discard");';
  const run = await fixture.run(original);
  const next = fixture.engine.amendRun(run, { script: workflowFixture(original.replace("discard", "new")) });
  await fixture.waitFor(() => next.meta.status === "completed");
  assert.equal(next.snapshot().replayedAsks, 1);
  const calls = fixture.calls();
  assert.deepEqual(calls.map(c => c.resumed), [false, true, false]);
  assert.match(calls[2].prompt, /ok: first/);
  assert.doesNotMatch(calls[2].prompt, /discard/);
});

test("amend checks the whole named agent request prefix before reusing later asks", async (t) => {
  const fixture = await askFixture(t);
  const original = `
const reviewer = agent("reviewer");
await reviewer.ask("old context");
return await reviewer.ask("summarize preceding context");`;
  const run = await fixture.run(original);
  assert.equal(run.meta.status, "completed");
  const revised = fixture.engine.amendRun(run, { script: workflowFixture(original.replace("old context", "new context")) });
  await fixture.waitFor(() => revised.meta.status === "completed");
  assert.equal(revised.snapshot().replayedAsks, 0);
  assert.deepEqual(fixture.calls().map(({ resumed }) => resumed), [false, true, false, true]);
});

test("amend invalidates an answer when the shape changes under the same type name", async (t) => {
  const fixture = await askFixture(t);
  const original = `
interface Verdict { approved: boolean; feedback: string }
return await agent("reviewer").ask<Verdict>("review");
`;
  const run = await fixture.run(original);
  assert.equal(run.meta.status, "completed");
  const revised = fixture.engine.amendRun(run, { script: workflowFixture(original.replace("feedback: string", 'feedback: "looks fine"')) });
  await fixture.waitFor(() => revised.meta.status === "completed");
  assert.equal(revised.snapshot().replayedAsks, 0);
  assert.equal(fixture.calls().length, 2);
});

for (const recompute of [false, true]) {
  const title = recompute ? "a model refresh recomputes only default-routed asks" : "replayed asks display the model that produced the answer";
  test(title, async (t) => {
    const fixture = await askFixture(t);
    const { Journal } = await import("../dist/journal.js");
    const script = workflowFixture(`
await agent("default").ask("default request");
return await agent("pinned", { model: "pinned-model" }).ask("pinned request");`);
    const original = fixture.engine.createRun({ name: "original model", model: "old-model", script });
    await original.startExecution();
    assert.equal(original.meta.status, "completed");

    const next = fixture.engine.createRun({ name: "new default model", model: "new-model", script });
    next.meta.resumeCompletedModel = "old-model";
    next.meta.recomputeDefaultModel = recompute;
    Journal.saveImportedCache(next.dir, Journal.loadCache(original.dir));
    next.saveMeta();
    await next.startExecution();
    assert.equal(next.meta.status, "completed");

    const observed = next.snapshot().monitor.agents;
    assert.equal(observed.find((ask) => ask.agent === "default").model, recompute ? "new-model" : "old-model");
    assert.equal(observed.find((ask) => ask.agent === "pinned").model, "pinned-model");
    assert.equal(fixture.calls().length, recompute ? 3 : 2);
    assert.equal(next.snapshot().replayedAsks, recompute ? 1 : 2);
  });
}
