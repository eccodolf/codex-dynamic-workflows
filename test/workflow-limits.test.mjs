import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { compileWorkflow } from "../dist/compiler.js";
import { Engine } from "../dist/engine.js";
import { Store } from "../dist/store.js";
import { callTool } from "../dist/tools.js";

function fixture(t) {
  const temp = fs.realpathSync(os.tmpdir());
  const workspace = fs.mkdtempSync(path.join(temp, "wf-limits-"));
  const engine = new Engine(workspace);
  t.after(() => {
    for (const run of engine.runs.values()) run.journal.close();
    const resolved = fs.realpathSync(workspace);
    assert.equal(path.dirname(resolved), temp);
    assert.match(path.basename(resolved), /^wf-limits-/);
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  return { workspace, engine, store: new Store(workspace) };
}

test("channel buffer overflow reports its name and capacity", async (t) => {
  const { engine } = fixture(t);
  const run = engine.createRun({ name: "overflow", script: `
const items = channel<number>("unread");
for (let i = 0; i < 1025; i++) items.send(i);
items.close();
return 1;
` });
  await run.startExecution();
  assert.equal(run.meta.status, "errored");
  assert.match(run.snapshot().error.message, /unread.*buffer limit.*1024/);
});

const loopAfterIO = `
const command = await world.run("node", ["-e", "process.stdout.write('ready')"]);
for (let i = 0; i <= 1000000; i++) {}
return command.stdout;
`;

test("a run enforces its loop budget after a real command completes", async (t) => {
  const { engine } = fixture(t);
  const run = engine.createRun({ name: "loop after command", script: loopAfterIO });
  await run.startExecution();
  assert.equal(run.meta.status, "errored");
  assert.match(run.snapshot().error.message, /synchronous execution limit/i);
  assert.ok(run.journal.all().some((entry) => entry.k === "run" && entry.result.stdout === "ready"));
});

test("eval snippets enforce the loop budget after awaiting a command", async (t) => {
  const context = fixture(t);
  const result = await callTool(context, "workflow_eval_snippet", { workspace: context.workspace, code: loopAfterIO, allow_commands: true });
  assert.equal(result.isError, true);
  assert.match(result.text, /synchronous execution limit/i);
});

test("scripts cannot shadow the workflow loop checkpoint", () => {
  const result = compileWorkflow("shadow.ts", "const __wfCheckLoop = () => {}; for (let i = 0; i < 1; i++) {}", "run");
  assert.equal(result.ok, false);
  assert.ok(result.diagnostics.some((entry) => /reserved.*workflow runtime/.test(entry.message)));
});

test("agent options with a retired per-ask search budget produce a migration diagnostic", () => {
  const result = compileWorkflow("budget.ts", `
const persona = { system: "review", budget: { webSearch: 3 } };
agent("reviewer", persona);
`, "run");
  assert.equal(result.ok, false);
  assert.ok(result.diagnostics.some((entry) => /Remove.*budget.*no per-ask.*search/i.test(entry.message)));
});

test("time waiting for I/O does not spend the next synchronous loop slice", async (t) => {
  const { engine } = fixture(t);
  const run = engine.createRun({ name: "loop before and after I/O", script: `
let count = 0;
for (let i = 0; i < 2; i++) count++;
await world.run("node", ["-e", "setTimeout(() => {}, 1100)"]);
for (let i = 0; i < 2; i++) count++;
return count;
` });
  await run.startExecution();
  assert.equal(run.meta.status, "completed");
  assert.equal(run.snapshot().result, 4);
});
