import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { buildPrompt, parseEscalation, extractSessionId, extractTokens, codexAsk, codexBinary } from "../dist/subagent.js";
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

test("extractTokens takes the largest total seen", () => {
  assert.equal(extractTokens('{"total_token_usage":{"total_tokens":100}}\n{"total_token_usage":{"total_tokens":250}}'), 250);
  assert.equal(extractTokens("nothing"), undefined);
});

test("codexBinary prefers CODEX_BIN", () => {
  assert.equal(codexBinary(), stubBin);
});

test("codexAsk returns the final message and session id", async () => {
  const callsBefore = fs.existsSync(stubLogPath(ws)) ? fs.readFileSync(stubLogPath(ws), "utf8") : "";
  const res = await codexAsk({ cwd: ws, prompt: "hello there", sandbox: "read-only" });
  assert.match(res.text, /ok: hello there/);
  assert.match(res.sessionId, /^s-/);
  assert.equal(res.tokens, 1234);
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
