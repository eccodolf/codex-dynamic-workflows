import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const smokeName = "codex-parent-cli-smoke";
const smokeScript = new URL("./codex-parent-cli-smoke.ts", import.meta.url);

export function verifySmoke(logPath, tracePath) {
  const runDir = dirname(logPath);
  const lines = readFileSync(logPath, "utf8").split(/\r?\n/);
  const start = lines.findLastIndex((line) => /^\[[^\]]+\] --- run /.test(line));
  const runId = /^\[[^\]]+\] --- run "codex-parent-cli-smoke" \((wf-[a-z0-9-]+)\) started ---$/
    .exec(lines[start] ?? "")?.[1];
  assert(runId, "The latest execution has no smoke workflow header.");

  const execution = lines.slice(start);
  const cliLines = execution.filter((line) => /^\[[^\]]+\] Codex CLI /.test(line));
  assert.equal(cliLines.length, 1, "Expected exactly one Codex CLI launch.");
  const cli = /^\[[^\]]+\] Codex CLI (\S+) via (\S+): (.+)$/.exec(cliLines[0]);
  assert.equal(cli?.[2], "parent", "The smoke workflow did not launch Codex CLI via parent.");

  const statusLine = execution.findLastIndex((line) => /^\[[^\]]+\] status: /.test(line));
  assert(statusLine > execution.indexOf(cli[0]) &&
    /^\[[^\]]+\] status: completed — CODEX_PARENT_CLI_SMOKE_OK$/.test(execution[statusLine] ?? ""),
  "The latest execution did not complete with CODEX_PARENT_CLI_SMOKE_OK.");
  const { status, name } = JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8"));
  assert(status === "completed" && name === smokeName, "Expected a completed smoke workflow.");
  assert.equal(readFileSync(join(runDir, "script.ts"), "utf8"), readFileSync(smokeScript, "utf8"),
    "The run did not execute the repository smoke workflow.");

  const { agents } = JSON.parse(readFileSync(join(runDir, "activity.json"), "utf8"));
  assert(agents?.length === 1 && agents[0].agent === "runtime-check" && agents[0].history === "live" &&
    agents[0].state === "completed" && agents[0].attempt === 1 && agents[0].cliVersion === cli[1],
  "Expected one completed real subagent attempt with the logged Codex CLI version.");
  assert.equal(execution.filter((line) => /^\[[^\]]+\] ask runtime-check#1 settled\b/.test(line)).length,
    1, "Expected exactly one settled subagent response.");

  const trace = readFileSync(tracePath, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(cli[1], trace.find(({ event }) => event === "cli/session")?.version,
    "The subagent CLI version differs from the CLI that started the session.");
  const isStart = ({ event, tool }) => event === "item/started" && tool === "workflow_start";
  const starts = trace.filter(isStart);
  assert(starts.length === 1 && starts[0].runId === runId, "Expected one workflow_start for this run.");
  const startCompleted = trace.findIndex(({ event, tool, status, runId: id }) =>
    event === "item/completed" && tool === "workflow_start" && status === "completed" && id === runId);
  const dashboardHook = trace.findIndex(({ event, status, runId: id }) =>
    event === "hook/completed" && status === "completed" && id === runId);
  const dashboardRendered = trace.findIndex(({ event, runId: id }) =>
    event === "tui/dashboard_displayed" && id === runId);
  const firstWait = trace.findIndex(({ event, tool }) => event === "item/started" && tool === "workflow_wait");
  assert(trace.indexOf(starts[0]) < startCompleted && startCompleted < dashboardHook &&
    dashboardHook < dashboardRendered && dashboardRendered < firstWait && trace[firstWait]?.runId === runId,
  "Expected workflow_start completion, hook output, terminal display, then the first workflow_wait.");
  const url = trace[dashboardRendered].url;
  const dashboard = /^http:\/\/127\.0\.0\.1:\d+\/#run=(wf-[a-z0-9-]+)&token=\[redacted\]$/.exec(url);
  assert(dashboard?.[1] === runId && trace[dashboardHook].url === url,
    "The terminal must display the hook's dashboard link for this run.");

  return {
    runId, status, subagentAsks: 1, version: cli[1], source: cli[2], launcher: cli[3],
    cliLine: start + execution.indexOf(cli[0]) + 1, statusLine: start + statusLine + 1,
    traceLines: { startCompleted: startCompleted + 1, dashboardHook: dashboardHook + 1,
      dashboardRendered: dashboardRendered + 1, firstWait: firstWait + 1 },
    logPath, tracePath,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [logPath, tracePath] = process.argv.slice(2);
  assert(logPath && tracePath, "Usage: node scripts/cli-smoke/verify.mjs <live.log> <cli-trace.jsonl>");
  console.log(JSON.stringify(verifySmoke(logPath, tracePath), null, 2));
}
