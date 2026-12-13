import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Give scripts used to test a single runtime operation a caller-controlled branch. */
export function workflowFixture(source) {
  return `if (args.skipFixture === true) return; ${source}`;
}

/**
 * Deterministic `codex exec` stub for tests. Behavior is driven by markers in the prompt:
 *   ESCALATE  -> reply with the escalation JSON
 *   BADJSON   -> reply with prose once; valid JSON on a corrective "Reply again" turn
 *   Tournament match -> choose B in round one, then A, unless INVALID_WINNER or EMPTY_REASON
 *   REJECT_ONCE / REJECT_ALWAYS / REJECT_REVISION / EMPTY_FEEDBACK -> planner verification scenarios
 *   NOREPLY   -> exit without writing the final message
 *   SLOW      -> sleep 700ms first (for stop-mid-ask tests)
 *   WRITE_THEN_WAIT -> append an edit, wait for the test to release the reply
 *   WRITE_THEN_FAIL -> emit an oversized file change before a connection failure
 *   WORKTREE_CHANGE -> add and delete files in an isolated checkout
 *   WORKTREE_NESTED -> add root and nested paths alongside a tracked edit
 *   WORKTREE_IGNORE -> ignore another writer's text file
 * plus the typed-JSON contract: when the ask carries a type instruction, reply with JSON.
 * Every invocation appends a line to $WF_STUB_LOG so tests can assert replay/cache behavior.
 */
const STUB = String.raw`
import * as fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("codex-cli 0.173.0"); } else {
const oIdx = args.indexOf("-o");
const outFile = oIdx >= 0 ? args[oIdx + 1] : null;
let stdin = "";
try { stdin = fs.readFileSync(0, "utf8"); } catch {}
const logFile = process.env.WF_STUB_LOG;
const mIdx = args.indexOf("-m");
if (logFile) fs.appendFileSync(logFile, JSON.stringify({ resumed: args.includes("resume"), model: mIdx >= 0 ? args[mIdx + 1] : null, args, cwd: process.cwd(), prompt: stdin.slice(-300) }) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sid = "s-" + Math.random().toString(36).slice(2, 10);
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: sid }) + "\n");
const emitUsage = () => process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 234, reasoning_output_tokens: 0 } }) + "\n");
const task = (stdin.match(/TASK:\n([^\n]*)/) || ["", "(no task)"])[1];
let reply = "ok: " + task.slice(0, 60);
if (stdin.includes("Reply with ONLY valid JSON")) {
  if (stdin.includes("NEVERJSON")) reply = "I will never give you JSON, sorry.";
  else if (stdin.includes("BADJSON") && !stdin.includes("Reply again")) reply = "Sure — definitely good, trust me.";
  else if (task.includes("Tournament match ")) reply = JSON.stringify({
    winner: stdin.includes("INVALID_WINNER") ? "C" : task.includes("Tournament match 1.") ? "B" : "A",
    rationale: stdin.includes("EMPTY_REASON") ? " " : "Simpler to implement",
  });
  else if (stdin.includes("REJECT_ALWAYS") || (stdin.includes("REJECT_ONCE") && !stdin.includes("Candidate: revised answer"))) reply = JSON.stringify({ approved: false, feedback: "missing tests" });
  else if (stdin.includes("REJECT_REVISION") && stdin.includes("Candidate: revised answer")) reply = JSON.stringify({ approved: false, feedback: "missing documentation" });
  else if (stdin.includes("EMPTY_FEEDBACK")) reply = JSON.stringify({ approved: true, feedback: "  " });
  else reply = JSON.stringify({ approved: true, feedback: "looks fine" });
} else if (stdin.includes("REJECT_ONCE") && stdin.includes("missing tests")) reply = "revised answer";
if (/^ESCALATE/m.test(stdin) && !stdin.includes("Reply again")) reply = JSON.stringify({ escalate: true, question: "Threshold 94 or 96?", evidence: "gate capped at 95" });
if (stdin.includes("SLOW")) await sleep(700);
if (task.includes("WORKTREE_IGNORE")) fs.writeFileSync(".gitignore", "*.txt\n");
if (task.includes("WORKTREE_NESTED")) {
  fs.mkdirSync("dir");
  fs.writeFileSync("dir/item", "nested\n");
  fs.writeFileSync("new file.txt", "new\n");
  fs.writeFileSync("release-reply", "changed\n");
}
if (task.includes("WORKTREE_CHANGE")) {
  fs.writeFileSync("new file.txt", "new content\n");
  fs.unlinkSync("release-reply");
}
if (stdin.includes("WRITE_THEN_WAIT")) {
  fs.appendFileSync("writes.txt", "edit\n");
  for (let i = 0; i < 250 && !fs.existsSync("release-reply"); i++) await sleep(20);
}
if (stdin.includes("WRITE_THEN_FAIL")) {
  fs.appendFileSync("oversized.txt", "edit\n");
  const changes = [{ kind: "update", path: "oversized.txt", diff: "x".repeat(256 * 1024) }];
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "file_change", changes } }) + "\n");
  process.stdout.write(JSON.stringify({ type: "turn.failed", error: { message: "connection reset" } }) + "\n");
  process.exitCode = 1;
}
emitUsage();
if (outFile && !stdin.includes("NOREPLY")) fs.writeFileSync(outFile, reply, "utf8");
}
`;

export function setupStub(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "codex-stub.mjs"), STUB, "utf8");
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(dir, "codex-stub.cmd"), '@node "%~dp0codex-stub.mjs" %*\n', "utf8");
  } else {
    const sh = path.join(dir, "codex-stub.sh");
    fs.writeFileSync(sh, '#!/bin/sh\nexec node "$(dirname "$0")/codex-stub.mjs" "$@"\n', "utf8");
    fs.chmodSync(sh, 0o755);
  }
  const bin = process.platform === "win32" ? path.join(dir, "codex-stub.cmd") : path.join(dir, "codex-stub.sh");
  process.env.CODEX_BIN = bin;
  return bin;
}

export function makeWorkspace(prefix) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  fs.mkdirSync(path.join(ws, "src"), { recursive: true });
  fs.writeFileSync(path.join(ws, "src", "a.ts"), "export const a = 1;\n// TODO: fix a\n");
  fs.writeFileSync(path.join(ws, "src", "b.ts"), "export const b = 2;\n");
  return ws;
}

export function stubLogPath(ws) {
  return path.join(ws, "stub-calls.jsonl");
}

export function readStubCalls(ws) {
  const file = stubLogPath(ws);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

/** Wait until fn() returns truthy or the timeout elapses. */
export async function waitFor(fn, { timeoutMs = 8000, intervalMs = 25 } = {}) {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition never met");
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** Wait for a run to reach a terminal-ish status. */
export async function waitRun(run, statuses = ["completed", "errored", "waiting_holes"], timeoutMs = 10000) {
  return waitFor(() => statuses.includes(run.meta.status) && !run.isLive() ? run.meta.status : undefined, { timeoutMs });
}
