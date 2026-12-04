#!/usr/bin/env node
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { Engine } from "./engine.js";
import { Store } from "./store.js";
import { storageOptions } from "./storage.js";
import { TOOLS, callTool, type ToolContext } from "./tools.js";

declare const __WF_PACKAGE_VERSION__: string;
const version = typeof __WF_PACKAGE_VERSION__ === "undefined" ? "development" : __WF_PACKAGE_VERSION__;
const workspace = path.resolve(process.env.CODEX_WF_ROOT || process.cwd());
const pluginRoot = fileURLToPath(new URL("../", import.meta.url));

const server = new Server(
  { name: "codex-dynamic-workflows", version },
  { capabilities: { tools: {} } },
);

const ctx: ToolContext = {
  engine: new Engine(workspace, storageOptions(workspace, pluginRoot)),
  store: new Store(workspace),
  pluginRoot,
  explicitWorkspace: !!process.env.CODEX_WF_ROOT,
  workspaceHint: async () => {
    if (!server.getClientCapabilities()?.roots) return undefined;
    try {
      const { roots } = await server.listRoots({}, { timeout: 2000 });
      const files = roots.filter((root) => root.uri.startsWith("file:"));
      return files.length === 1 ? fileURLToPath(files[0]!.uri) : undefined;
    } catch {
      return undefined; // a caller can always provide workspace explicitly
    }
  },
};
server.onclose = () => { void ctx.viewer?.close(); };

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
  const { name, arguments: args } = request.params;
  const result = await callTool(ctx, name, args ?? {});
  return {
    content: [{ type: "text", text: result.text }],
    isError: result.isError === true,
  };
});

process.on("uncaughtException", (err) => {
  process.stderr.write(`[codex-dynamic-workflows] uncaught: ${err.stack ?? err.message}\n`);
});

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`[codex-dynamic-workflows] ready (default workspace: ${workspace}; runs: ${ctx.engine.runsDir()})\n`);
}

void main();
