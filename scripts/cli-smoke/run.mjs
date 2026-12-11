import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import pty from "node-pty";
import { verifySmoke } from "./verify.mjs";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const workflow = "scripts/cli-smoke/codex-parent-cli-smoke.ts";
const codexHome = resolve(process.env.CODEX_HOME || join(homedir(), ".codex"));
const daemon = join(codexHome, "packages", "app-server-daemon", "current", "bin", "codex.exe");
const codex = process.argv[2] || (process.platform === "win32" && existsSync(daemon) ? daemon : "codex");
const version = /^codex-cli (\S+)$/.exec(execFileSync(codex, ["--version"], { encoding: "utf8" }).trim())?.[1];
assert(version, "Could not read the version of the selected Codex executable.");

const pluginId = "codex-dynamic-workflows@eccodolf";
const pluginList = JSON.parse(execFileSync(codex, ["plugin", "list", "-m", "eccodolf", "--json"], { encoding: "utf8" }));
const plugin = pluginList.installed.find(({ pluginId: id }) => id === pluginId);
assert(plugin?.enabled && plugin.version, "Dynamic Workflows must be installed and enabled.");
const dashboardName = "codex-dynamic-workflows-dashboard";
const dashboard = pluginList.installed.find(({ pluginId: id, enabled }) => id === dashboardName + "@eccodolf" && enabled);
const hookPackage = dashboard ?? plugin;
const hookPath = join(codexHome, "plugins", "cache", "eccodolf", hookPackage.name, hookPackage.version, "hooks", "hooks.json");
assert(existsSync(hookPath), "Install and enable Dynamic Workflows Dashboard from the eccodolf marketplace.");

const artifacts = join(workspace, ".smoke");
mkdirSync(artifacts, { recursive: true });
const out = mkdtempSync(join(artifacts, "codex-parent-cli-smoke-"));
const tracePath = join(out, "cli-trace.jsonl");
let seq = 0;
const record = (event) => appendFileSync(tracePath, JSON.stringify({ seq: ++seq, ...event }) + "\n");
record({ event: "cli/session", version, executable: codex, pluginVersion: plugin.version,
  dashboardPluginVersion: hookPackage.version, workspace });
console.log("Trace: " + tracePath);

const token = randomBytes(32).toString("hex");
let connected = false;
const relay = new WebSocketServer({
  host: "127.0.0.1",
  port: 0,
  verifyClient: ({ req }) => !connected && req.headers.authorization === "Bearer " + token,
});
await new Promise((ok, fail) => {
  relay.once("listening", ok);
  relay.once("error", fail);
});

const prompt = "Run the explicitly approved workflow codex-parent-cli-smoke exactly once in " + workspace +
  ". Use dynamic-workflows MCP. Call workflow_create with workspace " + workspace +
  ", name codex-parent-cli-smoke, path " + workflow + ", invocation explicit," +
  " read-only sandbox and empty world_commands. Use workflow_start with its confirmation. Then call workflow_wait" +
  " with timeout_ms 20000 until terminal status. Do not call workflow_view, manually display the dashboard," +
  " change settings, or spawn another agent. Report the terminal status.";
const terminal = pty.spawn(codex, [
  "--remote", "ws://127.0.0.1:" + relay.address().port,
  "--remote-auth-token-env", "WF_SMOKE_RELAY_TOKEN",
  "--cd", workspace, prompt,
], {
  cwd: workspace, env: { ...process.env, WF_SMOKE_RELAY_TOKEN: token, TERM: "xterm-256color" },
  cols: 250, rows: 45, name: "xterm-256color",
});

let server;
let runId;
let dashboardUrl;
let rendered = false;
let finished = false;
let termOutput = "";
const timeout = setTimeout(() => stop(Error("Smoke timed out. Inspect the trace and check CLI prompts.")), 210_000);

function stop(error) {
  if (finished) return;
  finished = true;
  clearTimeout(timeout);
  for (const socket of relay.clients) socket.terminate();
  relay.close();
  server?.kill();
  if (error) {
    const diagnostic = normalizedTerminal(termOutput).replace(/[a-f0-9]{64}/g, "[redacted]");
    writeFileSync(join(out, "terminal-diagnostic.txt"), diagnostic);
    console.error(error.message + "\nTrace: " + tracePath);
    process.exitCode = 1;
  }
  setTimeout(() => {
    try { process.kill(terminal.pid); } catch {}
    process.exit(process.exitCode ?? 0);
  }, 1500).unref();
}

function normalizedTerminal(value) {
  return value
    .replace(/\x1b\](?:(?!\x1b\\)[^\x07])*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x20]/g, "");
}

terminal.onData((data) => {
  if (finished) return;
  if (data.includes("\x1b[6n")) terminal.write("\x1b[1;1R");
  if (data.includes("\x1b[?u")) terminal.write("\x1b[?0u");
  if (data.includes("\x1b[c")) terminal.write("\x1b[?1;2c");
  termOutput = (termOutput + data).slice(-200_000);
  const screen = normalizedTerminal(termOutput);
  if (!runId && screen.includes("Trustthisfolder?")) {
    stop(Error("Codex requires folder trust. Open Codex in this checkout, review the folder, and rerun the smoke."));
  }
  if (!runId && /Hooks(?:need|eed)review/i.test(screen)) {
    stop(Error("The CLI requires hook review. Trust the installed dashboard hook through /hooks, then rerun the smoke."));
  }
  if (!rendered && dashboardUrl && screen.includes("Workflowdashboard:" + dashboardUrl)) {
    rendered = true;
    record({ event: "tui/dashboard_displayed", runId, url: dashboardUrl.replace(/token=.*/, "token=[redacted]") });
  }
});
terminal.onExit(({ exitCode }) => stop(Error("Codex TUI exited before verification (exit " + exitCode + ").")));

relay.on("connection", (socket) => {
  connected = true;
  server = spawn(codex, ["app-server", "--stdio"], { cwd: workspace, windowsHide: true });
  server.on("error", stop);
  server.on("exit", (code) => stop(Error("Codex app-server exited before verification (exit " + code + ").")));
  server.stderr.resume();
  server.stdin.on("error", stop);
  socket.on("message", (data) => server.stdin.write(data.toString() + "\n"));
  socket.on("close", () => stop(Error("The Codex TUI disconnected before verification.")));

  createInterface({ input: server.stdout }).on("line", (line) => {
    if (finished) return;
    if (socket.readyState === 1) socket.send(line);
    try {
      const { method, params } = JSON.parse(line);
      const item = params?.item;
      if (item?.type === "mcpToolCall" && item.tool.startsWith("workflow_") &&
          ["item/started", "item/completed"].includes(method)) {
        const id = item.arguments?.run_id;
        record({ event: method, tool: item.tool, status: item.status, runId: id });
        if (method === "item/started" && item.tool === "workflow_create") {
          const script = item.arguments?.path;
          assert(typeof script === "string" && relative(join(workspace, workflow), resolve(workspace, script)) === "",
            "Expected workflow_create to use the repository smoke workflow.");
        }
        if (method === "item/started" && item.tool === "workflow_start") {
          assert(!runId && /^wf-[a-z0-9-]+$/.test(id ?? ""), "Expected exactly one workflow_start with a valid run ID.");
          runId = id;
        }
      }

      const hook = params?.run;
      if (method === "hook/completed" && hook?.sourcePath && relative(hookPath, hook.sourcePath) === "") {
        const url = /Workflow dashboard: (http:\/\/127\.0\.0\.1:\d+\/#run=(wf-[a-z0-9-]+)&token=[a-f0-9]{64})/
          .exec(JSON.stringify(hook.entries));
        if (url && url[2] === runId) {
          dashboardUrl = url[1];
          record({ event: method, status: hook.status, runId, url: dashboardUrl.replace(/token=.*/, "token=[redacted]") });
        }
      }

      if (method === "turn/completed") {
        record({ event: method, status: params?.turn?.status });
        if (!runId) return;
        const data = process.env.CODEX_WF_DATA_DIR || join(codexHome, "dynamic-workflows");
        const logPath = resolve(data, "runs", runId, "live.log");
        const summary = JSON.stringify(verifySmoke(logPath, tracePath), null, 2) + "\n";
        writeFileSync(join(out, "verified.json"), summary);
        console.log(summary.trimEnd());
        stop();
      }
    } catch (error) {
      stop(error);
    }
  });
});
