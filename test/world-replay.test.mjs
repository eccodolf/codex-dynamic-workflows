import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { waitFor, workflowFixture } from "./helpers.mjs";

function fixture(t) {
  const temp = fs.realpathSync(os.tmpdir());
  const workspace = fs.mkdtempSync(path.join(temp, "wf-world-replay-"));
  const engines = [new Engine(workspace), new Engine(workspace)];
  t.after(() => {
    for (const engine of engines) {
      for (const run of engine.runs.values()) run.journal.close();
    }
    const resolved = fs.realpathSync(workspace);
    assert.equal(path.dirname(resolved), temp);
    assert.match(path.basename(resolved), /^wf-world-replay-/);
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const marker = path.join(workspace, "counter");
  const command = 'const fs = require("node:fs");' +
    'const n = fs.existsSync("counter") ? Number(fs.readFileSync("counter", "utf8")) + 1 : 1;' +
    'fs.writeFileSync("counter", String(n)); process.stdout.write(String(n));';
  const worldCall = 'world.run("node", ["-e", ' + JSON.stringify(command) + "])";
  return { workspace, marker, worldCall, engine: engines[0], observer: engines[1] };
}

test("repeated world.run at one site records different results and replays each after filling a hole", async (t) => {
  const { marker, worldCall, engine, observer } = fixture(t);
  const run = engine.createRun({
    name: "repeated commands",
    script: `
const outputs: string[] = [];
for (let i = 0; i < 2; i++) {
  outputs.push((await ${worldCall}).stdout);
}
await hole<void>("finish", "Continue");
return outputs;`,
  });
  await run.startExecution();
  assert.equal(run.meta.status, "waiting_holes");
  assert.equal(fs.readFileSync(marker, "utf8"), "2");

  const restored = observer.getRun(run.id);
  assert.deepEqual(restored.fillHole("finish", "return;"), { ok: true, restarted: true });
  await waitFor(() => restored.meta.status === "completed");
  assert.deepEqual(restored.snapshot().result, ["1", "2"]);
  assert.equal(fs.readFileSync(marker, "utf8"), "2");
});

test("amend replays the original site when a new earlier world.run has identical inputs", async (t) => {
  const { marker, worldCall, engine } = fixture(t);
  const original = engine.createRun({
    name: "original site",
    script: workflowFixture(`const original = await ${worldCall}; return original.stdout;`),
  });
  await original.startExecution();
  assert.equal(original.snapshot().result, "1");

  const successor = engine.amendRun(original, {
    script: workflowFixture(`const inserted = await ${worldCall}; const original = await ${worldCall}; return [inserted.stdout, original.stdout];`),
  });
  await waitFor(() => successor.meta.status === "completed");
  assert.deepEqual(successor.snapshot().result, ["2", "1"]);
  assert.equal(fs.readFileSync(marker, "utf8"), "2");
});

test("reopening with a started command and no outcome refuses to run it again", async (t) => {
  const { marker, worldCall, engine, observer } = fixture(t);
  const longCall = worldCall.replace("process.stdout.write(String(n));", "if (n === 1) setTimeout(() => {}, 60000);");
  const run = engine.createRun({ name: "interrupted command", script: workflowFixture(`return await ${longCall};`) });
  const execution = run.startExecution();
  await waitFor(() => fs.existsSync(marker));
  run.stop("fixture interrupted the command");
  await execution;

  const restored = observer.getRun(run.id);
  restored.resume();
  await waitFor(() => restored.meta.status !== "running");
  assert.equal(restored.meta.status, "errored");
  assert.match(restored.snapshot().error.message, /outcome is unknown/);
  assert.equal(fs.readFileSync(marker, "utf8"), "1");
});

test("a legacy command result without occurrence metadata is not reused or silently rerun", async (t) => {
  const { marker, engine } = fixture(t);
  const args = ["-e", 'require("node:fs").writeFileSync("counter", "1")'];
  const run = engine.createRun({
    name: "legacy command journal",
    script: workflowFixture(`return await world.run("node", ${JSON.stringify(args)});`),
  });
  const { sha256 } = await import("../dist/util.js");
  const key = `w2|${sha256(JSON.stringify(["node", args, ".", { timeoutMs: 300000, output: "capture" }]))}`;
  run.journal.append({ k: "run", key, cmd: "node", args, result: { exitCode: 0, stdout: "legacy", stderr: "" } });

  await run.startExecution();
  assert.equal(run.meta.status, "errored");
  assert.match(run.snapshot().error.message, /occurrence metadata/);
  assert.equal(fs.existsSync(marker), false);
});

test("amend refuses to guess when the number of indistinguishable world.run sites changes", async (t) => {
  const { marker, worldCall, engine } = fixture(t);
  const original = engine.createRun({ name: "original bare call", script: workflowFixture(`await ${worldCall}; return 1;`) });
  await original.startExecution();
  assert.equal(original.meta.status, "completed");

  const successor = engine.amendRun(original, { script: workflowFixture(`await ${worldCall}; await ${worldCall}; return 2;`) });
  await waitFor(() => successor.meta.status !== "running");
  assert.equal(successor.meta.status, "errored");
  assert.match(successor.snapshot().error.message, /recorded call sites are ambiguous/);
  assert.equal(fs.readFileSync(marker, "utf8"), "1");
});

test("amend replays equivalent timeout and output defaults but executes changed options", async (t) => {
  const { marker, worldCall, engine } = fixture(t);
  const original = engine.createRun({ name: "command options", script: workflowFixture(`return await ${worldCall};`) });
  await original.startExecution();
  assert.equal(original.snapshot().result.stdout, "1");

  const withOptions = (options) => workflowFixture(`return await ${worldCall.slice(0, -1)}, ${options});`);
  const equivalent = engine.amendRun(original, { script: withOptions('{ timeoutMs: 300000, output: "capture" }') });
  await waitFor(() => equivalent.meta.status === "completed");
  assert.equal(equivalent.snapshot().result.stdout, "1");
  assert.equal(fs.readFileSync(marker, "utf8"), "1");

  const changed = engine.amendRun(equivalent, { script: withOptions('{ output: "discard" }') });
  await waitFor(() => changed.meta.status === "completed");
  assert.equal(changed.snapshot().result.stdout, "");
  assert.equal(fs.readFileSync(marker, "utf8"), "2");
});
