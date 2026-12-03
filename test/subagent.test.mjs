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
