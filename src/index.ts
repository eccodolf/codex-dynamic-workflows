#!/usr/bin/env node
import * as path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { Engine } from "./engine.js";
import { Store } from "./store.js";
import { TOOLS, callTool, type ToolContext } from "./tools.js";

const workspace = path.resolve(process.env.CODEX_WF_ROOT || process.cwd());

const server = new Server(
  { name: "codex-dynamic-workflows", version: "0.1.0" },
  { capabilities: { tools: {} } },
);

const ctx: ToolContext = { engine: new Engine(workspace), store: new Store(workspace) };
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
  process.stderr.write(`[codex-dynamic-workflows] ready (workspace: ${workspace})\n`);
}

void main();
