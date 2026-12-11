import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifySmoke } from "../scripts/cli-smoke/verify.mjs";

test("the CLI smoke verifier requires a parent launch and the dashboard before the first wait", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wf-cli-smoke-"));
  const write = (file, contents) => writeFileSync(join(dir, file), contents, "utf8");
  t.after(() => {
    for (const file of ["live.log", "meta.json", "activity.json", "script.ts", "cli-trace.jsonl"]) {
      rmSync(join(dir, file), { force: true });
    }
    rmdirSync(dir);
  });

  const name = "codex-parent-cli-smoke";
  const runId = "wf-smoke-test";
  const version = "5.4.3-demo";
  const url = "http://127.0.0.1:12345/#run=" + runId + "&token=[redacted]";
  const logPath = join(dir, "live.log");
  const tracePath = join(dir, "cli-trace.jsonl");
  const log = [
    '[00:00:00] --- run "' + name + '" (' + runId + ") started ---",
    "[00:00:00] Codex CLI " + version + " via parent: codex",
    "[00:00:01] ask runtime-check#1 settled (100 tokens)",
    "[00:00:01] status: completed — CODEX_PARENT_CLI_SMOKE_OK",
  ].join("\n");
  write("live.log", log);
  write("meta.json", JSON.stringify({ status: "completed", name }));
  write("activity.json", JSON.stringify({ agents: [
    { agent: "runtime-check", history: "live", state: "completed", attempt: 1, cliVersion: version },
  ] }));
  copyFileSync(new URL("../scripts/cli-smoke/codex-parent-cli-smoke.ts", import.meta.url), join(dir, "script.ts"));

  const start = { event: "item/started", tool: "workflow_start", runId };
  const started = { event: "item/completed", tool: "workflow_start", status: "completed", runId };
  const hook = { event: "hook/completed", status: "completed", runId, url };
  const display = { event: "tui/dashboard_displayed", runId, url };
  const wait = { event: "item/started", tool: "workflow_wait", runId };
  const writeTrace = (...events) => write("cli-trace.jsonl",
    [{ event: "cli/session", version }, ...events].map((event) => JSON.stringify(event)).join("\n"));
  writeTrace(start, started, hook, display, wait);
  const proof = verifySmoke(logPath, tracePath);
  assert.equal(proof.status, "completed");
  assert.equal(proof.version, version);
  assert.equal(proof.subagentAsks, 1);
  assert.deepEqual(proof.traceLines, { startCompleted: 3, dashboardHook: 4, dashboardRendered: 5, firstWait: 6 });

  writeTrace(start, started, hook, wait, display, wait);
  assert.throws(() => verifySmoke(logPath, tracePath), /terminal display/);
  writeTrace(start, started, hook, wait);
  assert.throws(() => verifySmoke(logPath, tracePath), /terminal display/);
  writeTrace(start, started, hook, { ...display, url: url.replace(":12345", ":12346") }, wait);
  assert.throws(() => verifySmoke(logPath, tracePath), /dashboard link/);
  writeTrace(start, started, hook, display, wait);
  write("live.log", log.replace(" via parent:", " via npm:"));
  assert.throws(() => verifySmoke(logPath, tracePath), /via parent/);
});
