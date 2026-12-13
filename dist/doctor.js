import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Engine } from "./engine.js";
import { prepareCodexRuntime } from "./launcher.js";
import { storageOptions } from "./storage.js";
const MCP_TIMEOUT = 12000;
function directoryCheck(directory, forStorage = false) {
    try {
        let candidate = directory;
        let stat = fs.statSync(candidate, { throwIfNoEntry: false });
        while (forStorage && !stat) {
            candidate = path.dirname(candidate);
            stat = fs.statSync(candidate, { throwIfNoEntry: false });
        }
        if (!stat?.isDirectory())
            throw new Error(candidate + " is not a directory");
        fs.accessSync(candidate, fs.constants.R_OK | fs.constants.X_OK | fs.constants.W_OK);
        return { ok: true, path: directory };
    }
    catch (error) {
        return { ok: false, path: directory, error: error.message };
    }
}
async function withMcp(entry, env, action) {
    const client = new Client({ name: "workflow-local-check", version: "1.0.0" });
    const transport = new StdioClientTransport({
        command: process.execPath, args: [entry], env, stderr: "ignore",
    });
    try {
        await client.connect(transport, { timeout: MCP_TIMEOUT });
        return await action(client);
    }
    finally {
        await client.close();
    }
}
async function checkCodex() {
    try {
        const { version, source, launcher } = await prepareCodexRuntime();
        return { ok: true, version, source, launcher };
    }
    catch (error) {
        return { ok: false, error: error.message };
    }
}
async function checkMcp(entry, env) {
    try {
        const tools = await withMcp(entry, env, async (client) => {
            const listing = await client.listTools(undefined, { timeout: MCP_TIMEOUT });
            return listing.tools.map((tool) => tool.name);
        });
        if (!tools.includes("workflow_plan") || !tools.includes("workflow_create") || !tools.includes("workflow_status")) {
            throw new Error("The server does not expose the expected workflow tools");
        }
        return { ok: true, entry, tools };
    }
    catch (error) {
        return { ok: false, entry, error: error.message };
    }
}
export async function doctor(entry, pluginRoot, workspace) {
    const runsRoot = new Engine(workspace, storageOptions(workspace, pluginRoot)).runsDir();
    const env = {
        CODEX_WF_ROOT: workspace,
        CODEX_HOME: process.env.CODEX_HOME ?? "",
        CODEX_WF_DATA_DIR: process.env.CODEX_WF_DATA_DIR ?? "",
    };
    const [codex, mcp] = await Promise.all([checkCodex(), checkMcp(entry, env)]);
    const version = process.versions.node;
    const checks = {
        node: { ok: Number(version.split(".")[0]) >= 22, version, minimum: 22 },
        codex,
        workspace: directoryCheck(workspace),
        storage: directoryCheck(runsRoot, true),
        mcp,
    };
    return { ok: Object.values(checks).every((check) => check.ok), checks };
}
export async function demo(entry) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-demo-"));
    try {
        const workspace = path.join(root, "project");
        fs.mkdirSync(workspace);
        fs.writeFileSync(path.join(workspace, "sample.txt"), "First line\nSecond line\n", "utf8");
        const env = {
            CODEX_WF_ROOT: workspace,
            CODEX_HOME: path.join(root, "codex-home"),
            CODEX_WF_DATA_DIR: path.join(root, "state"),
            CODEX_BIN: path.join(root, "no-codex-in-demo"),
        };
        return await withMcp(entry, env, async (client) => {
            const signal = AbortSignal.timeout(17_000);
            const call = async (name, args) => {
                const response = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: MCP_TIMEOUT });
                const content = response.content;
                const text = Array.isArray(content) ? content.find((item) => item.type === "text")?.text : undefined;
                if (typeof text !== "string" || response.isError)
                    throw new Error(text ?? "Missing result from " + name);
                return JSON.parse(text);
            };
            const created = await call("workflow_create", {
                workspace, name: "Local workflow demo", sandbox: "read-only", auto_confirm: true,
                script: [
                    'phase("Read sample");',
                    'const sample = await files.read("sample.txt");',
                    'phase("Report result");',
                    'const trimmed = sample.trimEnd();',
                    'report({ lines: trimmed ? trimmed.split("\\n").length : 0 });',
                    'return "Local workflow completed.";',
                ].join("\n"),
            });
            if (typeof created.run_id !== "string")
                throw new Error("The built-in workflow did not compile");
            const args = { run_id: created.run_id };
            let snapshot = await call("workflow_status", args);
            while (snapshot.status === "running") {
                snapshot = await call("workflow_wait", { ...args, timeout_ms: 1000 });
            }
            if (snapshot.status !== "completed")
                throw new Error("The demo did not complete: " + JSON.stringify(snapshot.error ?? snapshot.status));
            const { status, phases, reports, result } = snapshot;
            return { status, phases, reports, result };
        });
    }
    finally {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
}
