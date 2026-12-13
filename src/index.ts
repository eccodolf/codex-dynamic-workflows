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
import type { Socket } from "node:net";
import { connectService, startService } from "./service.js";
import { inheritCodexParent, resolveCodexLaunch } from "./launcher.js";
import { Store } from "./store.js";
import { codexThreadWorkspace, storageOptions } from "./storage.js";
import { TOOLS, callTool, type ToolContext } from "./tools.js";
import { MCP_APP_CONTENT, MCP_APP_EXTENSION, MCP_APP_MIME_TYPE, MCP_APP_RESOURCE, MCP_APP_TOOL } from "./mcp-app.js";

declare const __WF_PACKAGE_VERSION__: string;
const version = typeof __WF_PACKAGE_VERSION__ === "undefined" ? "development" : __WF_PACKAGE_VERSION__;
const workspace = path.resolve(process.env.CODEX_WF_ROOT || process.cwd());
const pluginRoot = fileURLToPath(new URL("../", import.meta.url));

process.on("uncaughtException", (err) => {
  process.stderr.write(`[codex-dynamic-workflows] uncaught: ${err.stack ?? err.message}\n`);
});

async function serve(engine: Engine, socket?: Socket, shutdown?: () => void): Promise<void> {
  const mcpAppEnabled = process.env.CODEX_WF_MCP_APP === "1";
  const server = new Server(
    { name: "codex-dynamic-workflows", version },
    { capabilities: { tools: {}, ...(mcpAppEnabled ? { resources: {}, extensions: { [MCP_APP_EXTENSION]: {} } } : {}) } },
  );

  const ctx: ToolContext = {
    engine,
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
  server.onclose = () => { shutdown?.(); void ctx.viewer?.close(); };
  socket?.once("close", () => { void server.close(); });

  const clientSupportsApp = () => {
    // Codex can read widget resources even when its MCP client omits the UI extension.
    if (server.getClientVersion()?.name === "codex-mcp-client") return true;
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
      visibility: ["model", "app"], resourceUri: MCP_APP_RESOURCE.uri, preferredModelDisplayMode: "inline",
    } } }] };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const { name, arguments: args } = request.params;
    const threadId = request.params._meta?.threadId;
    const useCodexWorkspace = name === MCP_APP_TOOL.name && mcpAppEnabled &&
      !ctx.explicitWorkspace && typeof threadId === "string" &&
      server.getClientVersion()?.name === "codex-mcp-client";
    const toolContext = useCodexWorkspace ? {
      ...ctx,
      workspaceHint: async () => (await ctx.workspaceHint?.()) ?? await codexThreadWorkspace(threadId),
    } : ctx;
    const result = await callTool(toolContext, name, args ?? {});
    return {
      content: [{ type: "text", text: result.text }],
      isError: result.isError === true,
      ...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
    };
  });

  const transport = new StdioServerTransport(socket, socket);
  await server.connect(transport);
}

function watchQuota(engine: Engine) {
  const controller = new AbortController();
  let checking = false;
  const resumeQuota = async () => {
    if (checking) return;
    checking = true;
    try {
      await engine.resumeDueQuotaRuns(Date.now(), controller.signal);
    } catch (error) {
      process.stderr.write(`[codex-dynamic-workflows] quota resume scan failed: ${(error as Error).message}\n`);
    } finally {
      checking = false;
    }
  };
  void resumeQuota();
  const timer = setInterval(resumeQuota, 30_000).unref();
  return () => { controller.abort(); clearInterval(timer); };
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
  if (mode === "--service") {
    const launch = resolveCodexLaunch();
    return connectService(fileURLToPath(import.meta.url), version, launch.source === "parent" ? launch.command : "");
  }
  if (mode !== undefined && mode !== "--worker") {
    try {
      const { historyCli } = await import("./history-cli.js");
      await historyCli(process.argv.slice(2), workspace, pluginRoot);
    } catch (error) {
      process.stderr.write((error as Error).message + "\n");
      process.exitCode = 1;
    }
    return;
  }
  const workflowMode = process.env.CODEX_WF_MODE ?? "explicit";
  const autoResumeQuota = process.env.CODEX_WF_AUTO_RESUME_QUOTA === "1" &&
    (workflowMode === "explicit" || workflowMode === "auto");
  const engine = new Engine(workspace, { ...storageOptions(workspace, pluginRoot), autoResumeQuota });
  if (mode === "--worker") {
    inheritCodexParent(process.argv[4] ?? "");
    if (startService(process.argv[3]!, engine, socket => serve(engine, socket)) && autoResumeQuota) watchQuota(engine);
  } else {
    await serve(engine, undefined, autoResumeQuota ? watchQuota(engine) : undefined);
    process.stderr.write(`[codex-dynamic-workflows] ready (default workspace: ${workspace}; runs: ${engine.runsDir()})\n`);
  }
}

void main().catch(error => {
  process.stderr.write(`[codex-dynamic-workflows] ${(error as Error).message}\n`);
  process.exitCode = 1;
});
