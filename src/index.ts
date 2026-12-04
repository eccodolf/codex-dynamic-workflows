#!/usr/bin/env node
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { Engine } from "./engine.js";
import { Store } from "./store.js";
import { storageOptions } from "./storage.js";
import { TOOLS, callTool, type ToolContext } from "./tools.js";
import { MCP_APP_CONTENT, MCP_APP_EXTENSION, MCP_APP_MIME_TYPE, MCP_APP_RESOURCE, MCP_APP_TOOL } from "./mcp-app.js";

declare const __WF_PACKAGE_VERSION__: string;
const version = typeof __WF_PACKAGE_VERSION__ === "undefined" ? "development" : __WF_PACKAGE_VERSION__;
const workspace = path.resolve(process.env.CODEX_WF_ROOT || process.cwd());
const pluginRoot = fileURLToPath(new URL("../", import.meta.url));

process.on("uncaughtException", (err) => {
  process.stderr.write(`[codex-dynamic-workflows] uncaught: ${err.stack ?? err.message}\n`);
});

async function serve(): Promise<void> {
  const mcpAppEnabled = process.env.CODEX_WF_MCP_APP === "1";
  const server = new Server(
    { name: "codex-dynamic-workflows", version },
    { capabilities: { tools: {}, ...(mcpAppEnabled ? { resources: {}, extensions: { [MCP_APP_EXTENSION]: {} } } : {}) } },
  );

  const ctx: ToolContext = {
    engine: new Engine(workspace, storageOptions(workspace, pluginRoot)),
    store: new Store(workspace),
    pluginRoot,
    explicitWorkspace: !!process.env.CODEX_WF_ROOT,
    mcpAppEnabled,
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

  const clientSupportsApp = () => {
    const app = server.getClientCapabilities()?.extensions?.[MCP_APP_EXTENSION];
    const mimeTypes = app && "mimeTypes" in app ? app.mimeTypes : undefined;
    return Array.isArray(mimeTypes) && mimeTypes.includes(MCP_APP_MIME_TYPE);
  };
  if (mcpAppEnabled) {
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: clientSupportsApp() ? [MCP_APP_RESOURCE] : [] }));
    server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
      if (params.uri !== MCP_APP_RESOURCE.uri || !clientSupportsApp()) throw new McpError(ErrorCode.InvalidParams, "Resource not found.");
      return { contents: [MCP_APP_CONTENT] };
    });
  }
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (!mcpAppEnabled) return { tools: TOOLS };
    if (!clientSupportsApp()) return { tools: [...TOOLS, MCP_APP_TOOL] };
    const visibility = ["model"];
    const tools = TOOLS.map((tool) => ({ ...tool, _meta: { ui: { visibility } } }));
    return { tools: [...tools, { ...MCP_APP_TOOL, _meta: { ui: {
      visibility, resourceUri: MCP_APP_RESOURCE.uri, preferredModelDisplayMode: "inline",
    } } }] };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const { name, arguments: args } = request.params;
    const result = await callTool(ctx, name, args ?? {});
    return {
      content: [{ type: "text", text: result.text }],
      isError: result.isError === true,
      ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
    };
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`[codex-dynamic-workflows] ready (default workspace: ${workspace}; runs: ${ctx.engine.runsDir()})\n`);
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  if (mode === "doctor" || mode === "demo") {
    const entry = fileURLToPath(import.meta.url);
    try {
      const { demo, doctor } = await import("./doctor.js");
      if (mode === "doctor") {
        const report = await doctor(entry, pluginRoot, workspace);
        console.log(JSON.stringify(report, null, 2));
        if (!report.ok) process.exitCode = 1;
      } else {
        console.log(JSON.stringify(await demo(entry), null, 2));
      }
    } catch (error) {
      console.log(JSON.stringify({ ok: false, error: (error as Error).message }, null, 2));
      process.exitCode = 1;
    }
    return;
  }
  if (mode !== undefined) {
    try {
      const { historyCli } = await import("./history-cli.js");
      await historyCli(process.argv.slice(2), workspace, pluginRoot);
    } catch (error) {
      process.stderr.write((error as Error).message + "\n");
      process.exitCode = 1;
    }
    return;
  }
  await serve();
}

void main();
