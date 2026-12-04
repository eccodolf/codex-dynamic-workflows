import { test } from "node:test";
import assert from "node:assert/strict";

import { CodexEventStream } from "../dist/codex-events.js";

function observe(emit) {
  const events = [];
  const stream = new CodexEventStream((event) => {
    events.push(event);
    return emit?.(event);
  });
  return { stream, events };
}

function line(event) {
  return `${JSON.stringify(event)}\n`;
}

function item(type, value, phase = "completed") {
  return line({ type: `item.${phase}`, item: { type, ...value } });
}

test("frames the official NDJSON sample and derives session and input-plus-output usage", () => {
  const { stream, events } = observe();
  assert.equal(stream.tokens, undefined);
  assert.equal(stream.cachedTokens, undefined);
  const sample = [
    '{"type":"thread.started","thread_id":"0199a213-81c0-7800-8aa1-bbab2a035a53"}',
    '{"type":"turn.started"}',
    '{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"bash -lc ls","status":"in_progress"}}',
    '{"type":"item.completed","item":{"id":"item_3","type":"agent_message","text":"Repo contains docs, sdk, and examples directories."}}',
    '{"type":"turn.completed","usage":{"input_tokens":24763,"cached_input_tokens":24448,"output_tokens":122,"reasoning_output_tokens":0}}',
  ].join("\n");
  // Neither arbitrary chunk boundaries nor a final missing newline lose an event.
  for (let offset = 0; offset < sample.length; offset += 7) stream.write(sample.slice(offset, offset + 7));
  stream.end();
  assert.equal(stream.sessionId, "0199a213-81c0-7800-8aa1-bbab2a035a53");
  assert.equal(stream.tokens, 24885);
  assert.equal(stream.cachedTokens, 24448);
  assert.deepEqual(stream.warnings, []);
  assert.equal(stream.failure, undefined);
  assert.ok(events.some((event) => event.kind === "session" && event.sessionId === stream.sessionId));
  assert.equal(events.filter((event) => event.kind === "turn").length, 2);
  assert.ok(events.some((event) => event.kind === "command" && event.text.includes("bash -lc ls") && event.text.includes("in_progress")));
  assert.ok(events.some((event) => event.kind === "message" && event.itemId === "item_3" && event.text === "Repo contains docs, sdk, and examples directories."));
  assert.ok(events.some((event) => event.kind === "usage" && event.tokens === 24885 && event.cachedTokens === 24448));
  assert.ok(events.every((event) => !Object.hasOwn(event, "timestamp") && !Object.hasOwn(event, "ts")));
});

test("decodes split UTF-8 buffers and flushes a final CRLF-free line exactly once", () => {
  const { stream, events } = observe();
  const bytes = Buffer.from(item("agent_message", { id: "unicode", text: "café 你好 👋" }).trimEnd());
  for (const byte of bytes) stream.write(Buffer.from([byte]));
  assert.equal(events.length, 0, "incomplete framing must not emit early");
  stream.end();
  stream.end();
  stream.write(item("agent_message", { id: "late", text: "too late" }));
  assert.deepEqual(events.map((event) => event.text), ["café 你好 👋"]);
  const other = observe();
  other.stream.write(`${item("agent_message", { text: "CRLF" }).trimEnd()}\r\n`);
  assert.equal(other.events[0].text, "CRLF");
});

test("advisory item errors wait for a fully framed line and are deduplicated warnings, not failures", () => {
  const { stream, events } = observe();
  const warning = item("error", { id: "warning", message: "Unrecognized configuration setting." });
  stream.write(warning.slice(0, 37));
  stream.write(warning.slice(37, -1));
  assert.deepEqual(stream.warnings, []);
  assert.deepEqual(events, []);
  stream.write("\n");
  stream.write(warning);
  stream.end();
  assert.deepEqual(stream.warnings, ["Unrecognized configuration setting."]);
  assert.equal(stream.failure, undefined);
  assert.deepEqual(events.map((event) => event.kind), ["warning"]);
});

test("top-level turn.failed and error events record a bounded fatal message", () => {
  for (const event of [
    { type: "turn.failed", error: { message: "Authentication expired", hidden_trace: "PRIVATE" } },
    { type: "error", message: "Authentication expired", internal: { secret: "PRIVATE" } },
  ]) {
    const { stream, events } = observe();
    stream.write(line(event));
    stream.end();
    assert.equal(stream.failure, "Authentication expired");
    assert.ok(events.some((value) => value.kind === "error" && value.text === "Authentication expired"));
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
  }
  const { stream, events } = observe();
  stream.write(line({ type: "turn.failed", error: { message: { private: "PRIVATE" } } }));
  stream.end();
  assert.equal(typeof stream.failure, "string");
  assert.ok(stream.failure.length > 0);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|\[object Object\]/);
});

test("allowlists file paths, tool summaries, web queries and todos without payload objects", () => {
  const { stream, events } = observe();
  stream.write(item("file_change", { id: "files", status: "completed", changes: [
    { path: "src/a.ts", kind: "update", diff: "PRIVATE_DIFF" },
    { path: "src/new.ts", kind: "add" },
    { path: "src/old.ts", kind: "delete" },
    { path: "PRIVATE_UNKNOWN_KIND", kind: "internal_trace" },
  ] }));
  stream.write(item("mcp_tool_call", { id: "mcp", server: "docs", tool: "search", status: "failed", arguments: { query: "PRIVATE_ARGUMENTS" }, result: { content: "PRIVATE_RESULT" }, error: { message: "Service unavailable", trace: "PRIVATE_TRACE" } }));
  stream.write(item("web_search", { id: "web", query: "public documentation", status: "completed", results: [{ text: "PRIVATE_RESULTS" }] }));
  stream.write(item("todo_list", { id: "plan", items: [
    { text: "Inspect repo", completed: true, reasoning: "PRIVATE_TODO" },
    { text: "Run checks", completed: false },
    { text: { secret: "PRIVATE_OBJECT" }, completed: false },
  ] }));
  stream.end();
  const files = events.filter((event) => event.kind === "file_change").map((event) => event.text).join("\n");
  for (const text of ["src/a.ts", "update", "src/new.ts", "add", "src/old.ts", "delete", "completed"]) assert.ok(files.includes(text), text);
  const tools = events.filter((event) => event.kind === "tool").map((event) => event.text).join("\n");
  for (const text of ["docs", "search", "failed", "Service unavailable", "public documentation"]) assert.ok(tools.includes(text), text);
  const plan = events.filter((event) => event.kind === "plan").map((event) => event.text).join("\n");
  assert.match(plan, /\[x\].*Inspect repo/);
  assert.match(plan, /\[ \].*Run checks/);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|internal_trace|\[object Object\]/);
  const allowed = new Set(["kind", "text", "event", "itemId", "sessionId", "tokens", "cachedTokens", "exitCode"]);
  assert.ok(events.every((event) => Object.keys(event).every((key) => allowed.has(key))));
});

test("ignores reasoning, hidden traces, unknown event/item types and non-string public fields", () => {
  const { stream, events } = observe();
  for (const value of [null, [], 42, "PRIVATE_PRIMITIVE", { type: "PRIVATE_UNKNOWN", usage: { input_tokens: 999 }, thread_id: "PRIVATE_ID" }, { type: "item.completed", item: null }]) stream.write(line(value));
  for (const phase of ["started", "updated", "completed"]) {
    stream.write(item("reasoning", { id: "private", text: "PRIVATE_REASONING", summary: "PRIVATE_SUMMARY" }, phase));
    stream.write(item("unknown", { id: "private", text: "PRIVATE_UNKNOWN", payload: { message: "PRIVATE_PAYLOAD" } }, phase));
  }
  stream.write(item("agent_message", { id: "bad", text: { hidden_trace: "PRIVATE_OBJECT" } }));
  stream.write(item("agent_message", { id: "public", text: "Public reply", reasoning: "PRIVATE_REASONING", payload: { text: "PRIVATE_PAYLOAD" } }));
  stream.end();
  assert.equal(stream.sessionId, undefined);
  assert.equal(stream.tokens, undefined);
  assert.equal(stream.cachedTokens, undefined);
  assert.deepEqual(stream.warnings, []);
  assert.deepEqual(events.map((event) => event.text), ["Public reply"]);
  assert.doesNotMatch(JSON.stringify({ events, warnings: stream.warnings, failure: stream.failure }), /PRIVATE/);
});

test("emits only the new suffix of cumulative public messages and deduplicates completion", () => {
  const { stream, events } = observe();
  stream.write(item("agent_message", { id: "message", text: "Hel" }, "started"));
  stream.write(item("agent_message", { id: "other", text: "Independent" }, "updated"));
  stream.write(item("agent_message", { id: "message", text: "Hello" }, "updated"));
  stream.write(item("agent_message", { id: "message", text: "Hello" }));
  stream.write(item("agent_message", { id: "message", text: "Hello" }));
  stream.end();
  assert.deepEqual(events.map((event) => event.text), ["Hel", "Independent", "lo"]);
});

test("streams cumulative command output deltas while preserving status and exit code", () => {
  const { stream, events } = observe();
  const command = { id: "cmd", command: "npm run check", status: "in_progress", aggregated_output: "", exit_code: null };
  stream.write(item("command_execution", command, "started"));
  stream.write(item("command_execution", { ...command, aggregated_output: "one\n" }, "updated"));
  const complete = { ...command, status: "completed", aggregated_output: "one\ntwo\n", exit_code: 0 };
  stream.write(item("command_execution", complete));
  stream.write(item("command_execution", complete));
  stream.end();
  assert.deepEqual(events.filter((event) => event.kind === "stdout").map((event) => event.text), ["one\n", "two\n"]);
  assert.equal(events.filter((event) => event.kind === "command").length, 2);
  assert.ok(events.some((event) => event.itemId === "cmd" && event.exitCode === 0 && event.text.includes("completed")));
  assert.ok(events.every((event) => event.itemId === "cmd"));
});

test("bounds UTF-8 public text, marks truncation, and still deduplicates large cumulative updates", () => {
  const { stream, events } = observe();
  const large = "你好👋".repeat(5000);
  stream.write(item("agent_message", { id: "large", text: large }, "updated"));
  stream.write(item("agent_message", { id: "large", text: large }));
  stream.write(item("agent_message", { id: "large", text: `${large}new suffix` }));
  stream.write(item("error", { message: "W".repeat(50000) }));
  stream.write(line({ type: "error", message: "F".repeat(50000) }));
  stream.end();
  const messages = events.filter((event) => event.kind === "message");
  assert.equal(messages.length, 2, "unchanged large updates must not replay");
  assert.equal(messages[1].text, "new suffix");
  assert.match(events[0].text, /truncated/i);
  for (const text of [...events.map((event) => event.text), ...stream.warnings, stream.failure]) {
    assert.ok(Buffer.byteLength(text, "utf8") <= 16 * 1024);
    assert.doesNotMatch(text, /\uFFFD/);
  }
});

test("malformed and oversized lines warn safely and recover only at the next newline", () => {
  const { stream, events } = observe();
  stream.write("PRIVATE_MALFORMED {not json}\n");
  stream.write("{\"type\":\"item.completed\",\"item\":\"PRIVATE_BROKEN\" BROKEN}\n");
  // Oversize one line across chunks; a valid-looking tail must not be reparsed.
  stream.write(`{\"PRIVATE_OVERSIZED\":\"${"z".repeat(2 * 1024 * 1024)}`);
  stream.write(item("agent_message", { text: "PRIVATE_VALID_LOOKING_TAIL" }));
  stream.write(item("agent_message", { text: "Recovered" }));
  stream.end();
  assert.deepEqual(events.filter((event) => event.kind === "message").map((event) => event.text), ["Recovered"]);
  assert.ok(stream.warnings.length >= 1 && stream.warnings.length <= 3);
  assert.ok(events.some((event) => event.kind === "warning"));
  assert.doesNotMatch(JSON.stringify({ events, warnings: stream.warnings }), /PRIVATE|zzzzzz/);
  assert.ok(events.every((event) => Buffer.byteLength(event.text, "utf8") <= 16 * 1024));
});

test("keeps warning history and per-item deduplication bounded on long streams", () => {
  const { stream, events } = observe();
  for (let index = 0; index < 2000; index++) {
    stream.write(item("agent_message", { id: `message-${index}`, text: "reply" }));
    stream.write(item("error", { message: `warning-${index}` }));
  }
  assert.ok(stream.warnings.length > 0 && stream.warnings.length <= 256, "warning metadata must be bounded");
  const countBefore = events.filter((event) => event.kind === "message").length;
  stream.write(item("agent_message", { id: "message-1999", text: "reply" }));
  assert.equal(events.filter((event) => event.kind === "message").length, countBefore, "a recent item must still deduplicate");
  stream.write(item("agent_message", { id: "message-0", text: "reply" }));
  assert.equal(events.filter((event) => event.kind === "message").length, countBefore + 1, "old item tracking must be evicted instead of growing forever");
  stream.end();
});

test("usage stays unknown until observed, validates counts, and does not double-count repeated totals", () => {
  const { stream, events } = observe();
  stream.write(line({ type: "turn.completed", usage: { reasoning_output_tokens: 99, input_tokens: -1, output_tokens: "42", cached_input_tokens: null } }));
  assert.equal(stream.tokens, undefined);
  assert.equal(stream.cachedTokens, undefined);
  stream.write(line({ type: "turn.completed", usage: { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 } }));
  assert.equal(stream.tokens, 0);
  assert.equal(stream.cachedTokens, 0);
  stream.write(line({ type: "turn.completed", usage: { input_tokens: 7, output_tokens: 3, cached_input_tokens: 4, reasoning_output_tokens: 200 } }));
  stream.write(line({ type: "turn.completed", usage: { input_tokens: 7, output_tokens: 3, cached_input_tokens: 4 } }));
  stream.write(line({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 2 } }));
  stream.end();
  assert.equal(stream.tokens, 10);
  assert.equal(stream.cachedTokens, 4);
  assert.deepEqual(events.filter((event) => event.kind === "usage").map((event) => [event.tokens, event.cachedTokens]), [[0, 0], [10, 4]]);
  const partial = observe();
  partial.stream.write(line({ type: "turn.completed", usage: { output_tokens: 5 } }));
  partial.stream.end();
  assert.equal(partial.stream.tokens, 5);
  assert.equal(partial.stream.cachedTokens, undefined);
});

test("observer throws and rejected observer promises never interrupt parsing", async () => {
  for (const observer of [() => { throw new Error("observer broke"); }, async () => { throw new Error("async observer broke"); }]) {
    const { stream } = observe(observer);
    assert.doesNotThrow(() => {
      stream.write(line({ type: "thread.started", thread_id: "session-safe" }));
      stream.write(line({ type: "turn.completed", usage: { input_tokens: 2, output_tokens: 3 } }));
      stream.end();
    });
    assert.equal(stream.sessionId, "session-safe");
    assert.equal(stream.tokens, 5);
  }
  await new Promise((resolve) => setImmediate(resolve));
});
