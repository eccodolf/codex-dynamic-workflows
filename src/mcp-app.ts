import { createHash } from "node:crypto";
import type { WfRun } from "./engine.js";
import { truncate } from "./util.js";

export const MCP_APP_EXTENSION = "io.modelcontextprotocol/ui";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const MCP_APP_RESOURCE = {
  uri: "ui://codex-dynamic-workflows/run/v1.html",
  name: "Workflow run summary",
  mimeType: MCP_APP_MIME_TYPE,
};

export const MCP_APP_TOOL = {
  name: "workflow_inspect",
  description: "Read a compact run summary for the current project. Use workflow_view for the full local monitor. Uses no models and does not change the run.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: "object" as const,
    properties: {
      run_id: { type: "string", description: "Workflow run id." },
      workspace: { type: "string", description: "Absolute project directory if the caller root is unknown." },
    },
    required: ["run_id"],
    additionalProperties: false,
  },
};

export function inspectionResult(run: WfRun) {
  const snapshot = run.snapshot();
  const monitor = snapshot.monitor as { agents: unknown[]; agentsDiscarded: number };
  const counts = (value: unknown) => Array.isArray(value) ? value.length : 0;
  const summary = {
    run_id: run.id,
    name: truncate(run.meta.name, 160),
    status: run.meta.status,
    execution: snapshot.execution,
    phases: counts(snapshot.phases),
    questions: counts(snapshot.questions),
    continuations: counts(snapshot.holes),
    artifacts: counts(snapshot.artifacts),
    agents: monitor.agents.length + monitor.agentsDiscarded,
  };
  return {
    text: JSON.stringify(summary, null, 2) + "\nFor the live monitor and artifacts, use workflow_view with run_id " + run.id + ".",
    structuredContent: summary,
  };
}

const bridge = `(() => {
  if (window.parent === window) return;
  const version = "2026-01-26";
  const statuses = {
    awaiting_confirmation: "Ожидает подтверждения",
    running: "В работе",
    waiting_holes: "Ожидает продолжения",
    completed: "Завершён",
    errored: "Ошибка",
    stopped: "Остановлен",
    superseded: "Есть новая версия",
  };
  const execution = {
    local: "В текущей сессии",
    other_session: "В другой сессии",
    interrupted: "Прерван",
    idle: "Нет активного процесса",
    unknown: "Не подтверждено",
  };
  const set = (id, value) => { document.getElementById(id).textContent = String(value); };
  let origin;
  let previousHeight;
  let observer;
  const send = (message) => window.parent.postMessage({ jsonrpc: "2.0", ...message }, origin && origin !== "null" ? origin : "*");
  const reportSize = () => {
    const height = Math.ceil(document.body.getBoundingClientRect().height);
    if (height === previousHeight) return;
    previousHeight = height;
    send({ method: "ui/notifications/size-changed", params: { height } });
  };
  function receive(event) {
    if (event.source !== window.parent || (origin !== undefined && event.origin !== origin)) return;
    const message = event.data;
    if (message?.jsonrpc !== "2.0") return;
    if (origin === undefined) {
      if (message.id !== 1 || message.result?.protocolVersion !== version) return;
      origin = event.origin;
      send({ method: "ui/notifications/initialized" });
      if (typeof ResizeObserver === "function") {
        observer = new ResizeObserver(reportSize);
        observer.observe(document.body);
      }
      return;
    }
    if (message.method === "ui/resource-teardown" && message.id !== undefined) {
      observer?.disconnect();
      window.removeEventListener("message", receive);
      send({ id: message.id, result: {} });
    } else if (message.method === "ping" && message.id !== undefined) {
      send({ id: message.id, result: {} });
    } else if (message.method === "ui/notifications/tool-result") {
      const result = message.params;
      const summary = result?.structuredContent;
      if (result?.isError || typeof summary?.run_id !== "string") {
        document.getElementById("summary").hidden = true;
        set("message", "Сведения о запуске недоступны.");
        return;
      }
      set("title", typeof summary.name === "string" ? summary.name : "Запуск workflow");
      set("run-id", summary.run_id);
      set("message", Object.hasOwn(statuses, summary.status) ? statuses[summary.status] : "Статус неизвестен");
      set("execution", Object.hasOwn(execution, summary.execution) ? execution[summary.execution] : "Не подтверждено");
      for (const key of ["phases", "questions", "continuations", "artifacts", "agents"]) {
        set(key, Number.isSafeInteger(summary[key]) && summary[key] >= 0 ? summary[key] : "—");
      }
      document.getElementById("summary").hidden = false;
    }
  }
  window.addEventListener("message", receive);
  send({
    id: 1, method: "ui/initialize",
    params: {
      protocolVersion: version,
      appInfo: { name: "Workflow run summary", version: "1.0.0" },
      appCapabilities: { availableDisplayModes: ["inline"] },
    },
  });
})();`;

const scriptHash = createHash("sha256").update(bridge).digest("base64");

export const MCP_APP_CONTENT = {
  ...MCP_APP_RESOURCE,
  _meta: { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } } },
  text: `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Сводка запуска</title>
<style>
:root{color-scheme:light dark;font:14px/1.5 system-ui,sans-serif}
body{margin:0;padding:16px;box-sizing:border-box;color:CanvasText;background:Canvas}
h1{font-size:1.15rem;margin:0}p{margin:.5rem 0}code,h1{overflow-wrap:anywhere}
dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(7rem,1fr));gap:.5rem;margin:.75rem 0}
dt{font-weight:500}dd{margin:0;font-variant-numeric:tabular-nums}
</style></head>
<body><main><h1 id="title">Сводка запуска</h1><p id="message" role="status">Загрузка сведений о запуске…</p>
<div id="summary" hidden><p><code id="run-id"></code> · <span id="execution"></span></p>
<dl><div><dt>Фазы</dt><dd id="phases"></dd></div><div><dt>Запросы агентам</dt><dd id="agents"></dd></div>
<div><dt>Вопросы</dt><dd id="questions"></dd></div><div><dt>Продолжения</dt><dd id="continuations"></dd></div>
<div><dt>Материалы</dt><dd id="artifacts"></dd></div></dl>
<p>Для живого монитора и просмотра материалов используйте <code>workflow_view</code> в Codex.</p></div></main>
<script>${bridge}</script></body></html>`,
};
