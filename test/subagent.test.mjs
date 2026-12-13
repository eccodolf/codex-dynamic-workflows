import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { buildPrompt, parseEscalation, extractSessionId, extractUsage, codexAsk, codexBinary, collectWarnings, isAskTimeout } from "../dist/subagent.js";
import { setupStub, makeWorkspace, stubLogPath } from "./helpers.mjs";

let ws;
let stubBin;

before(() => {
  ws = makeWorkspace("wf-subagent");
  stubBin = setupStub(path.join(ws, ".stub"));
  process.env.WF_STUB_LOG = stubLogPath(ws);
});

after(() => {
  delete process.env.WF_STUB_LOG;
  try { fs.rmSync(ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
});

test("buildPrompt carries the persona, contract, task and type", () => {
  const prompt = buildPrompt({ cwd: ws, prompt: "TASK TEXT", system: "You are a judge.", typeText: "interface V { ok: boolean }" });
  assert.match(prompt, /You are a judge\./);
  assert.match(prompt, /TASK:\nTASK TEXT/);
  assert.match(prompt, /path:line/);
  assert.match(prompt, /escalate/);
  assert.match(prompt, /interface V \{ ok: boolean \}/);
});

test("parseEscalation accepts only an exact escalation object", () => {
  const esc = parseEscalation('{"escalate": true, "question": "94 or 96?", "evidence": "capped at 95"}');
  assert.deepEqual(esc, { question: "94 or 96?", evidence: "capped at 95" });
  assert.equal(parseEscalation("I think we should escalate this."), undefined);
  assert.equal(parseEscalation('{"escalate": false, "question": "x"}'), undefined);
  assert.equal(parseEscalation('{"escalate": true, "question": ""}'), undefined);
  assert.equal(parseEscalation('not json at all'), undefined);
  assert.deepEqual(parseEscalation('```json\n{"escalate": true, "question": "q"}\n```'), { question: "q", evidence: undefined });
});

test("extractSessionId finds session/thread ids in the event stream", () => {
  const events = [
    '{"type":"thread.started","thread_id":"abc-123"}',
    '{"type":"item.completed","item":{}}',
  ].join("\n");
  assert.equal(extractSessionId(events), "abc-123");
  assert.equal(extractSessionId('{"session_id":"sess-9"}'), "sess-9");
  assert.equal(extractSessionId("no ids here"), undefined);
  assert.equal(extractSessionId("plain text"), undefined);
});

test("extractUsage reads the real turn.completed usage shape", () => {
  const stream = [
    '{"type":"turn.started"}',
    '{"type":"turn.completed","usage":{"input_tokens":64292,"cached_input_tokens":42240,"output_tokens":12,"reasoning_output_tokens":0}}',
  ].join("\n");
  assert.deepEqual(extractUsage(stream), { tokens: 64304, cached: 42240 });
  assert.equal(extractUsage("no usage here"), undefined);
  assert.deepEqual(extractUsage('{"usage":{"output_tokens":5}}'), { tokens: 5, cached: 0 });
});

test("codexBinary prefers CODEX_BIN", () => {
  assert.equal(codexBinary(), stubBin);
});

test("codexAsk returns the final message, session id and usage", async () => {
  const callsBefore = fs.existsSync(stubLogPath(ws)) ? fs.readFileSync(stubLogPath(ws), "utf8") : "";
  const res = await codexAsk({ cwd: ws, prompt: "hello there", sandbox: "read-only" });
  assert.match(res.text, /ok: hello there/);
  assert.match(res.sessionId, /^s-/);
  assert.equal(res.tokens, 1234);
  assert.equal(res.cachedTokens, 500);
  const callsAfter = fs.readFileSync(stubLogPath(ws), "utf8");
  assert.ok(callsAfter.length > callsBefore.length, "the stub was invoked");
});

test("codexAsk resumes when given a session id", async () => {
  const first = await codexAsk({ cwd: ws, prompt: "first turn", sandbox: "read-only" });
  const second = await codexAsk({ cwd: ws, prompt: "second turn", sandbox: "read-only", resumeSessionId: first.sessionId });
  assert.match(second.text, /ok: second turn/);
  const calls = fs.readFileSync(stubLogPath(ws), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(calls.at(-1).resumed, true);
});

test("codexAsk rejects when the binary cannot start", async () => {
  const saved = process.env.CODEX_BIN;
  process.env.CODEX_BIN = path.join(ws, "missing-binary");
  try {
    await assert.rejects(codexAsk({ cwd: ws, prompt: "x", sandbox: "read-only" }), /failed to start/);
  } finally {
    process.env.CODEX_BIN = saved;
  }
});

test("codexAsk rejects when no final message is produced", async () => {
  await assert.rejects(
    codexAsk({ cwd: ws, prompt: "NOREPLY please", sandbox: "read-only" }),
    /no final message/,
  );
});

test("collectWarnings pulls config error items out of the event stream", () => {
  const into = [];
  collectWarnings('{"type":"item.completed","item":{"type":"error","message":"Codex is ignoring 1 unrecognized configuration setting."}}\n', into);
  collectWarnings('{"type":"item.completed","item":{"type":"error","message":"Codex is ignoring 1 unrecognized configuration setting."}}\n', into);
  collectWarnings('{"type":"item.completed","item":{"type":"agent_message","text":"hi"}}\n', into);
  assert.deepEqual(into, ["Codex is ignoring 1 unrecognized configuration setting."]);
});

test("a stalled ask times out and is classified for the engine's retry", async () => {
  await assert.rejects(
    codexAsk({ cwd: ws, prompt: "SLOW stall", sandbox: "read-only" }, undefined, 200),
    (err) => isAskTimeout(err),
  );
});

test("codexAsk forwards available session and usage events before close", async () => {
  const events = [];
  let closed = false;
  let callbackRuntime;
  const result = await codexAsk({
    cwd: ws, prompt: "hello live events", sandbox: "read-only",
    onEvent: (event) => events.push({ event, closed }),
  }, (child, runtime) => {
    callbackRuntime = runtime;
    child.once("close", () => { closed = true; });
  });
  assert.ok(events.some(({ event }) => event.kind === "session" && event.sessionId === result.sessionId));
  assert.ok(events.some(({ event }) => event.kind === "usage" && event.tokens === 1234 && event.cachedTokens === 500));
  assert.ok(events.every((entry) => !entry.closed));
  assert.strictEqual(result.runtime, callbackRuntime);
});

// Exercise real pipes/process lifecycle without invoking Codex or a model.
function liveFixture(t, body) {
  const root = fs.mkdtempSync(path.join(ws, "live-"));
  const entry = path.join(root, "codex-live.mjs");
  fs.writeFileSync(entry, `
import * as fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("codex-cli 0.173.0\\n");
} else {
  const outFile = args[args.indexOf("-o") + 1];
  fs.readFileSync(0, "utf8");
  const emit = (event, newline = true) => process.stdout.write(JSON.stringify(event) + (newline ? "\\n" : ""));
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  ${body}
}
`);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return {
    command: process.execPath, argsPrefix: [entry], source: "override", launcher: entry,
    version: "0.173.0", checkedAt: "2026-12-04T00:00:00.000Z",
  };
}

function finalFile(child) {
  return child.spawnargs[child.spawnargs.indexOf("-o") + 1];
}

function injectLateData(child) {
  child.stdout.emit("data", Buffer.from('{"type":"item.completed","item":{"id":"late","type":"agent_message","text":"late message"}}\n'));
  child.stderr.emit("data", Buffer.from("late stderr\n"));
}

test("codexAsk streams normalized stdout and decoded stderr before the final file exists", async (t) => {
  const runtime = liveFixture(t, String.raw`
    emit({ type: "thread.started", thread_id: "live-session" });
    emit({ type: "turn.started" });
    const message = Buffer.from(JSON.stringify({ type: "item.updated", item: { id: "msg", type: "agent_message", text: "Hello 🌍" } }) + "\n");
    const split = message.indexOf(Buffer.from("🌍")) + 1;
    process.stdout.write(message.subarray(0, split));
    await sleep(30);
    process.stdout.write(message.subarray(split));
    const diagnostic = Buffer.from("stderr café 🌍\n");
    const stderrSplit = diagnostic.indexOf(Buffer.from("🌍")) + 1;
    process.stderr.write(diagnostic.subarray(0, stderrSplit));
    await sleep(30);
    process.stderr.write(diagnostic.subarray(stderrSplit));
    const warning = JSON.stringify({ type: "item.completed", item: { id: "warning", type: "error", message: "Config advisory" } });
    process.stdout.write(warning.slice(0, 33));
    await sleep(30);
    process.stdout.write(warning.slice(33) + "\n");
    emit({ type: "item.started", item: { id: "cmd", type: "command_execution", command: "npm run check", status: "in_progress", aggregated_output: "" } });
    emit({ type: "item.completed", item: { id: "cmd", type: "command_execution", command: "npm run check", status: "completed", aggregated_output: "check passed\n", exit_code: 0 } });
    emit({ type: "item.completed", item: { id: "private", type: "reasoning", text: "PRIVATE_REASONING" } });
    await sleep(100);
    fs.writeFileSync(outFile, "final from fixture");
    emit({ type: "turn.completed", usage: { input_tokens: 40, output_tokens: 2, cached_input_tokens: 21 } }, false);
  `);
  let child;
  let outFile;
  let closed = false;
  let callbackRuntime;
  const received = [];
  const result = await codexAsk({
    runtime, cwd: ws, prompt: "synthetic stream", sandbox: "read-only",
    onEvent: (event) => received.push({ event, closed, hasFinal: fs.existsSync(outFile) }),
  }, (process, actualRuntime) => {
    child = process;
    outFile = finalFile(child);
    callbackRuntime = actualRuntime;
    child.once("close", () => { closed = true; });
  });
  assert.equal(result.text, "final from fixture");
  assert.equal(result.sessionId, "live-session");
  assert.equal(result.tokens, 42);
  assert.equal(result.cachedTokens, 21);
  assert.deepEqual(result.warnings, ["Config advisory"]);
  assert.strictEqual(result.runtime, runtime);
  assert.strictEqual(callbackRuntime, runtime);
  const live = received.filter(({ event }) => ["message", "command", "stdout", "stderr", "warning"].includes(event.kind));
  for (const kind of ["message", "command", "stdout", "stderr", "warning"]) assert.ok(live.some(({ event }) => event.kind === kind), kind);
  assert.ok(live.every((entry) => !entry.closed && !entry.hasFinal), "events must arrive while work is running, not after reading -o");
  assert.equal(received.filter(({ event }) => event.kind === "message").map(({ event }) => event.text).join(""), "Hello 🌍");
  assert.equal(received.filter(({ event }) => event.kind === "stderr").map(({ event }) => event.text).join(""), "stderr café 🌍\n");
  assert.equal(received.filter(({ event }) => event.kind === "stdout").map(({ event }) => event.text).join(""), "check passed\n");
  assert.ok(received.some(({ event }) => event.kind === "usage" && event.tokens === 42));
  assert.doesNotMatch(JSON.stringify(received), /PRIVATE_REASONING|\uFFFD/);
  assert.equal(fs.existsSync(path.dirname(outFile)), false, "temporary final-message directory must be cleaned");
  const count = received.length;
  injectLateData(child);
  assert.equal(received.length, count, "closed children cannot emit late activity");
});

test("codexAsk ignores throwing and rejecting observers on both stdout and stderr", async (t) => {
  const runtime = liveFixture(t, String.raw`
    emit({ type: "thread.started", thread_id: "observer-session" });
    emit({ type: "item.completed", item: { type: "error", message: "Advisory" } });
    process.stderr.write("public diagnostic\n");
    fs.writeFileSync(outFile, "still succeeds");
    emit({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 2 } });
  `);
  for (const asynchronous of [false, true]) {
    const kinds = [];
    const result = await codexAsk({
      runtime, cwd: ws, prompt: "observer safety", sandbox: "read-only",
      onEvent: (event) => {
        kinds.push(event.kind);
        if (asynchronous) return Promise.reject(new Error("observer rejection"));
        throw new Error("observer exception");
      },
    });
    assert.equal(result.text, "still succeeds");
    assert.equal(result.sessionId, "observer-session");
    assert.equal(result.tokens, 3);
    assert.deepEqual(result.warnings, ["Advisory"]);
    assert.ok(kinds.includes("session") && kinds.includes("stderr"));
  }
  await new Promise((resolve) => setImmediate(resolve));
});

test("codexAsk rejects a nonzero exit despite a stale final message and cleans its output directory", async (t) => {
  const runtime = liveFixture(t, String.raw`
    fs.writeFileSync(outFile, "stale final text");
    process.stderr.write("exit diagnostic\n");
    process.exitCode = 7;
  `);
  let outFile;
  await assert.rejects(codexAsk({ runtime, cwd: ws, prompt: "nonzero", sandbox: "read-only" }, (child) => {
    outFile = finalFile(child);
  }), (err) => {
    assert.match(err.message, /code 7/);
    assert.match(err.message, /exit diagnostic/);
    return true;
  });
  assert.equal(fs.existsSync(path.dirname(outFile)), false);
});

test("codexAsk rejects signal termination despite a stale final message", async (t) => {
  const runtime = liveFixture(t, String.raw`
    fs.writeFileSync(outFile, "stale final text");
    emit({ type: "thread.started", thread_id: "kill-me" });
    await sleep(10000);
  `);
  let termination;
  await assert.rejects(codexAsk({ runtime, cwd: ws, prompt: "signal", sandbox: "read-only" }, (child) => {
    child.once("close", (code, signal) => { termination = { code, signal }; });
    child.stdout.once("data", () => child.kill("SIGTERM"));
  }, 5000), /signal|code [1-9]/);
  assert.ok(termination.signal || termination.code !== 0);
});

test("codexAsk rejects recorded top-level failures even when exit is zero and -o exists", async (t) => {
  for (const failure of [
    { type: "turn.failed", error: { message: "Authentication expired" } },
    { type: "error", message: "Authentication expired" },
  ]) {
    const runtime = liveFixture(t, `
      fs.writeFileSync(outFile, "stale final text");
      emit(${JSON.stringify(failure)}, false);
    `);
    const events = [];
    await assert.rejects(codexAsk({ runtime, cwd: ws, prompt: "fatal event", sandbox: "read-only", onEvent: (event) => events.push(event) }), /Authentication expired/);
    assert.ok(events.some((event) => event.kind === "error"));
  }
});

test("codexAsk reports the bounded stderr tail, not an unbounded or stale prefix", async (t) => {
  const runtime = liveFixture(t, String.raw`
    process.stderr.write("OLD_PREFIX" + "x".repeat(1024 * 1024) + "LATEST_TAIL");
  `);
  const events = [];
  await assert.rejects(codexAsk({ runtime, cwd: ws, prompt: "stderr only", sandbox: "read-only", onEvent: (event) => events.push(event) }), (err) => {
    assert.match(err.message, /no final message/);
    assert.match(err.message, /LATEST_TAIL/);
    assert.doesNotMatch(err.message, /OLD_PREFIX/);
    assert.ok(err.message.length < 1000);
    return true;
  });
  assert.ok(events.some((event) => event.kind === "stderr" && event.text.includes("LATEST_TAIL")));
  assert.ok(events.every((event) => Buffer.byteLength(event.text, "utf8") <= 16 * 1024));
});

test("progress refreshes the idle timer but never extends the absolute deadline", async (t) => {
  const runtime = liveFixture(t, `
    for (let i = 0; i < 7; i++) {
      emit({ type: "item.updated", item: { id: "p", type: "agent_message", text: "step " + i } });
      await sleep(180);
    }
    fs.writeFileSync(outFile, "ok");
  `);
  const request = { runtime, cwd: ws, prompt: "active", sandbox: "read-only" };
  assert.equal((await codexAsk(request, undefined, 900)).text, "ok");
  await assert.rejects(codexAsk(request, undefined, 900, 600), /maximum duration/);
});

test("codexAsk stops event delivery on timeout, ignores queued late data, and cleans temporary files", async (t) => {
  const runtime = liveFixture(t, String.raw`
    emit({ type: "thread.started", thread_id: "timeout-session" });
    setInterval(() => {
      emit({ type: "item.updated", item: { id: "waiting", type: "agent_message", text: "waiting" } });
      process.stderr.write("still waiting\n");
    }, 30);
  `);
  let child;
  let outFile;
  let closed;
  const events = [];
  await assert.rejects(codexAsk({ runtime, cwd: ws, prompt: "timeout events", sandbox: "read-only", onEvent: (event) => events.push(event) }, (process) => {
    child = process;
    outFile = finalFile(child);
    closed = new Promise((resolve) => child.once("close", resolve));
  }, 1000), (err) => isAskTimeout(err));
  const count = events.length;
  injectLateData(child);
  await closed;
  injectLateData(child);
  assert.equal(events.length, count);
  assert.equal(fs.existsSync(path.dirname(outFile)), false);
});

test("codexAsk keeps session and usage undefined when no corresponding public metadata is observed", async (t) => {
  const runtime = liveFixture(t, String.raw`
    emit({ type: "unknown", thread_id: "private", usage: { input_tokens: 99 } });
    fs.writeFileSync(outFile, "no metadata");
  `);
  const result = await codexAsk({ runtime, cwd: ws, prompt: "unknown metadata", sandbox: "read-only" });
  assert.equal(result.text, "no metadata");
  assert.equal(result.sessionId, undefined);
  assert.equal(result.tokens, undefined);
  assert.equal(result.cachedTokens, undefined);
  assert.deepEqual(result.warnings, []);
});
