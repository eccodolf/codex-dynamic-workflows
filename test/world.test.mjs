import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import * as world from "../dist/world.js";
import { CAPS } from "../dist/world.js";

let ws;
const NODE = process.execPath;

before(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), "wf-world-"));
  fs.mkdirSync(path.join(ws, "src", "deep"), { recursive: true });
  fs.writeFileSync(path.join(ws, "src", "a.ts"), "todo: alpha\n");
  fs.writeFileSync(path.join(ws, "src", "deep", "b.ts"), "todo: beta\n");
  fs.writeFileSync(path.join(ws, "plain.txt"), "text\n");
  fs.writeFileSync(path.join(ws, "blob.bin"), Buffer.from([0x00, 0x01, 0x02]));
  fs.mkdirSync(path.join(ws, "node_modules", "junk"), { recursive: true });
  fs.writeFileSync(path.join(ws, "node_modules", "junk", "j.ts"), "todo: junk\n");
});

after(() => {
  try { fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
});

test("runCommand captures exit code, stdout and stderr", async () => {
  const r = await world.runCommand(ws, NODE, ["-e", "console.log('out'); console.error('err'); process.exit(3)"]);
  assert.equal(r.exitCode, 3);
  assert.match(r.stdout, /out/);
  assert.match(r.stderr, /err/);
});

test("runCommand tail mode keeps only the last bytes", async () => {
  const r = await world.runCommand(ws, NODE, ["-e", "console.log('a'.repeat(3000))"], { output: { tail: 100 } });
  assert.ok(r.stdout.length <= 110);
  assert.match(r.stdout, /a{10,}/);
});

test("runCommand discard mode ignores output", async () => {
  const r = await world.runCommand(ws, NODE, ["-e", "console.log('x'.repeat(200))"], { output: "discard" });
  assert.equal(r.stdout, "");
  assert.equal(r.exitCode, 0);
});

test("runCommand times out and rejects", async () => {
  await assert.rejects(
    world.runCommand(ws, NODE, ["-e", "setTimeout(() => {}, 5000)"], { timeoutMs: 200 }),
    (err) => err.code === "Timeout",
  );
});

test("runCommand reports spawn failures", async () => {
  await assert.rejects(
    world.runCommand(ws, "definitely-not-a-command-xyz", []),
    (err) => err.code === "SpawnError",
  );
});

test("runCommand rejects when output overruns the cap", async () => {
  const original = CAPS.output;
  CAPS.output = 100;
  try {
    await assert.rejects(
      world.runCommand(ws, NODE, ["-e", "console.log('a'.repeat(1000))"]),
      (err) => err.code === "OutputCap",
    );
  } finally {
    CAPS.output = original;
  }
});

test("runCommand counts combined output bytes and stops a child at the cap", async (t) => {
  const original = CAPS.output;
  CAPS.output = 100;
  t.after(() => { CAPS.output = original; });
  let child;
  const script = 'process.stdout.write("é".repeat(40)); process.stderr.write("é".repeat(40)); setInterval(() => {}, 1000)';
  await assert.rejects(
    world.runCommand(ws, NODE, ["-e", script], { timeoutMs: 6000 }, (spawned) => {
      child = spawned;
      t.after(() => child.kill());
    }),
    (err) => err.code === "OutputCap",
  );
  if (child.exitCode === null && child.signalCode === null) {
    await once(child, "exit", { signal: AbortSignal.timeout(5000) });
  }
});

test("globFiles matches patterns and skips node_modules", () => {
  const files = world.globFiles(ws, "src/**/*.ts");
  assert.deepEqual(files, ["src/a.ts", "src/deep/b.ts"]);
  assert.equal(world.globFiles(ws, "*.txt").length, 1);
});

test("globFiles rejects rather than truncating over the cap", () => {
  const original = CAPS.glob;
  CAPS.glob = 1;
  try {
    assert.throws(() => world.globFiles(ws, "src/**/*.ts"), (err) => err.code === "ResultCap");
  } finally {
    CAPS.glob = original;
  }
});

test("readFileCapped reads inside the workspace and rejects escapes", () => {
  assert.match(world.readFileCapped(ws, "src/a.ts"), /alpha/);
  assert.throws(() => world.readFileCapped(ws, "../outside.txt"), (err) => err.code === "PathEscape");
  assert.throws(() => world.readFileCapped(ws, "src/../../outside.txt"), (err) => err.code === "PathEscape");
});

test("readFileCapped rejects files over the cap", () => {
  const original = CAPS.read;
  CAPS.read = 5;
  try {
    assert.throws(() => world.readFileCapped(ws, "src/a.ts"), (err) => err.code === "ReadCap");
  } finally {
    CAPS.read = original;
  }
});

test("grepFiles matches with line numbers and skips binaries", () => {
  const hits = world.grepFiles(ws, "todo: alpha", "src/**/*.ts");
  assert.deepEqual(hits, ["src/a.ts:1: todo: alpha"]);
  const none = world.grepFiles(ws, "todo", "*.bin");
  assert.deepEqual(none, []);
});

test("grepFiles rejects when results overrun maxResults", () => {
  assert.throws(() => world.grepFiles(ws, "todo", "src/**/*.ts", 0), (err) => err.code === "ResultCap");
});

test("gitChangedFiles lists modified and untracked files", () => {
  execFileSync("git", ["init", "-q"], { cwd: ws });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: ws });
  execFileSync("git", ["config", "user.name", "t"], { cwd: ws });
  execFileSync("git", ["add", "."], { cwd: ws });
  execFileSync("git", ["commit", "-qm", "initial"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "src", "a.ts"), "todo: alpha changed\n");
  fs.writeFileSync(path.join(ws, "new.ts"), "untracked\n");
  const changed = world.gitChangedFiles(ws);
  assert.ok(changed.includes("src/a.ts"));
  assert.ok(changed.includes("new.ts"));
  assert.ok(!changed.includes("plain.txt"));
});

test("gitChangedFiles with a base diffs against it", () => {
  execFileSync("git", ["add", "."], { cwd: ws });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "after-base.ts"), "later\n");
  const vsBase = world.gitChangedFiles(ws, "HEAD");
  assert.ok(vsBase.includes("after-base.ts"));
  assert.ok(!vsBase.includes("src/a.ts"));
});

test("gitChangedFiles rejects outside a repository", () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "wf-nogit-"));
  try {
    assert.throws(() => world.gitChangedFiles(outside), (err) => err.code === "SpawnError");
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("resolveInside resolves absolute-inside paths", () => {
  const resolved = world.resolveInside(ws, "src/../plain.txt");
  assert.equal(resolved, path.resolve(ws, "plain.txt"));
});
