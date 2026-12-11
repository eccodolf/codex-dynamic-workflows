import { createHash } from "node:crypto";
import type { ActivityStore } from "./activity.js";
import type { RunStatus, WfRun } from "./engine.js";
import type { PhaseGraph } from "./graph.js";
import { truncate } from "./util.js";

export const MCP_APP_EXTENSION = "io.modelcontextprotocol/ui";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const MCP_APP_RESOURCE = {
  uri: "ui://codex-dynamic-workflows/run/v5.html",
  name: "Project workflows",
  mimeType: MCP_APP_MIME_TYPE,
};

export const MCP_APP_TOOL = {
  name: "workflow_inspect",
  description: "Open the current project's recent workflow runs and inspect a run. Omit run_id to select the most recent run. Read-only and uses no models. Use workflow_view for the full local monitor.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    type: "object" as const,
    properties: {
      run_id: { type: "string", description: "Workflow run id." },
      workspace: { type: "string", description: "Absolute project directory if the caller root is unknown." },
      fullscreen: { type: "boolean", description: "Request fullscreen when the host supports it." },
    },
    additionalProperties: false,
  },
};

export function inspectionResult(run: WfRun | undefined, recent: { id: string; name: string; status: RunStatus }[]) {
  const runs = recent.map(({ id, name, status }) => ({ run_id: id, name: truncate(name, 160), status }));
  if (!run) return { text: "There are no workflow runs in this project yet.", structuredContent: { runs } };
  const snapshot = run.snapshot();
  const monitor = snapshot.monitor as ReturnType<ActivityStore["snapshot"]>;
  const graph = snapshot.phaseGraph as Pick<PhaseGraph, "edges"> & { nodes: (PhaseGraph["nodes"][number] & { state: string })[] };
  const labels = new Map(graph.nodes.map((node) => [node.id, truncate(node.label, 120)]));
  const agents = monitor.agents.slice(0, 48);
  const agentSummary = (agent: typeof agents[number]) => ({ name: truncate(agent.agent, 96), state: agent.state });
  const phases = graph.nodes.slice(0, 16);
  const timeline = phases.map((phase) => ({
    label: labels.get(phase.id)!,
    state: phase.state,
    dependencies: graph.edges.filter((edge) => edge.to === phase.id && labels.has(edge.from))
      .slice(0, 6).map((edge) => ({ label: labels.get(edge.from)!, kind: edge.kind })),
    agents: agents.filter((agent) => agent.phase === phase.id).map(agentSummary),
  }));
  const ungrouped = agents.filter((agent) => !agent.phase || !labels.has(agent.phase));
  if (ungrouped.length) timeline.push({ label: "Запросы вне этапов", state: "", dependencies: [], agents: ungrouped.map(agentSummary) });
  const timelineTruncated = graph.nodes.length > phases.length || monitor.agents.length > agents.length || monitor.agentsDiscarded > 0;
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
  if (!runs.some((item) => item.run_id === run.id)) {
    runs.push({ run_id: summary.run_id, name: summary.name, status: summary.status });
  }
  return {
    text: JSON.stringify(summary, null, 2) + "\nFor the live monitor and artifacts, use workflow_view with run_id " + run.id + ".",
    structuredContent: { ...summary, runs, timeline, timelineTruncated },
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
  const phaseStates = {pending:"Ожидает", active:"В работе", settled:"Завершён", waiting:"Нужен ответ", stopped:"Остановлен"};
  const agentStates = {queued:"В очереди", starting:"Запускается", running:"В работе", waiting_question:"Ждёт ответа", retrying:"Повторяет", completed:"Готово", errored:"Ошибка", stopped:"Остановлен", unknown:"Не подтверждено"};
  const element = (id) => document.getElementById(id);
  const set = (id, value) => { element(id).textContent = String(value); };
  const item = (tag, content, className) => {
    const node = document.createElement(tag);
    node.textContent = content;
    if (className) node.className = className;
    return node;
  };
  const refresh = element("refresh");
  const modeButton = element("display-mode");
  const chooser = element("runs");
  let origin;
  let previousHeight;
  let observer;
  let workspace;
  let selected;
  let sequence = 1;
  let pending;
  let backgroundRequest = false;
  let timer;
  let liveTimer;
  let optionsKey;
  let displayMode = "inline";
  let availableModes = [];
  let displayRequest;
  let displayTimer;
  let requestedFullscreenOnOpen = false;
  const send = (message) => window.parent.postMessage({ jsonrpc: "2.0", ...message }, origin && origin !== "null" ? origin : "*");
  const otherMode = () => displayMode === "fullscreen" ? "inline" : "fullscreen";
  function updateDisplayMode(context) {
    if (context?.displayMode === "inline" || context?.displayMode === "fullscreen") {
      displayMode = context.displayMode;
    }
    if (Array.isArray(context?.availableDisplayModes)) availableModes = context.availableDisplayModes;
    document.body.dataset.displayMode = displayMode;
    modeButton.textContent = displayMode === "fullscreen" ? "Свернуть" : "Развернуть";
    modeButton.hidden = !availableModes.includes(otherMode());
  }
  function finishDisplayRequest(mode) {
    const requested = displayRequest.mode;
    clearTimeout(displayTimer);
    displayRequest = undefined;
    modeButton.disabled = false;
    updateDisplayMode({ displayMode: mode });
    set("mode-notice", displayMode === requested ? "" : "Не удалось переключить режим.");
  }
  function requestDisplayMode(mode) {
    if (origin === undefined || mode === displayMode || displayRequest) return;
    if (!availableModes.includes(mode)) {
      set("mode-notice", "Этот режим недоступен.");
      return;
    }
    displayRequest = { id: ++sequence, mode };
    modeButton.disabled = true;
    set("mode-notice", "");
    displayTimer = setTimeout(() => finishDisplayRequest(), 10000);
    send({ id: displayRequest.id, method: "ui/request-display-mode", params: { mode } });
  }
  const reportSize = () => {
    const height = Math.ceil(document.body.getBoundingClientRect().height);
    if (height === previousHeight) return;
    previousHeight = height;
    send({ method: "ui/notifications/size-changed", params: { height } });
  };
  const statusLabel = (status) => Object.hasOwn(statuses, status) ? statuses[status] : "Статус неизвестен";
  function drawTimeline(summary) {
    const stages = summary.timeline || [];
    element("progress").hidden = !stages.length;
    element("timeline-limit").hidden = !summary.timelineTruncated;
    element("timeline").replaceChildren(...stages.map((phase) => {
      const row = item("li", "", "phase");
      const heading = item("h3", "", "phase-heading");
      heading.append(item("span", phase.label));
      if (Object.hasOwn(phaseStates, phase.state)) {
        const status = item("span", phaseStates[phase.state], "phase-state");
        status.dataset.state = phase.state;
        heading.append(status);
      }
      row.append(heading);
      if (phase.dependencies.length) {
        const links = new Set(phase.dependencies.map((edge) =>
          (edge.kind === "loop" ? "повтор из «" : "из «") + edge.label + "»"));
        row.append(item("p", "Связи: " + [...links].join(", "), "meta dependencies"));
      }
      if (phase.agents.length) {
        const requests = item("ul", "", "phase-agents");
        for (const agent of phase.agents) {
          const state = Object.hasOwn(agentStates, agent.state) ? agent.state : "unknown";
          const request = item("li", agent.name + " · " + agentStates[state], "agent");
          request.dataset.state = state;
          requests.append(request);
        }
        row.append(requests);
      }
      return row;
    }));
  }
  function finish(result) {
    clearTimeout(timer);
    clearTimeout(liveTimer);
    pending = undefined;
    backgroundRequest = false;
    refresh.disabled = false;
    const summary = result?.structuredContent;
    if (result?.isError || !Array.isArray(summary?.runs)) {
      const current = Array.from(chooser.options).find((option) => option.value === selected);
      if (current) current.selected = true;
      chooser.disabled = !chooser.options.length;
      set("notice", "Не удалось обновить сведения. Попробуйте ещё раз.");
      return;
    }
    selected = typeof summary.run_id === "string" ? summary.run_id : undefined;
    const key = JSON.stringify([selected, summary.runs]);
    if (key !== optionsKey) chooser.replaceChildren(...summary.runs.map((run) => {
      const option = document.createElement("option");
      option.value = run.run_id;
      option.textContent = run.name + " · " + statusLabel(run.status);
      option.selected = run.run_id === selected;
      return option;
    }));
    optionsKey = key;
    chooser.disabled = !summary.runs.length;
    element("run-picker").hidden = !summary.runs.length;
    element("summary").hidden = !selected;
    set("notice", selected ? "" : "В этом проекте пока нет запусков.");
    if (!selected) return;
    set("run-id", selected);
    set("message", statusLabel(summary.status));
    set("execution", Object.hasOwn(execution, summary.execution) ? execution[summary.execution] : "Не подтверждено");
    for (const key of ["phases", "questions", "continuations", "artifacts", "agents"]) {
      set(key, Number.isSafeInteger(summary[key]) && summary[key] >= 0 ? summary[key] : "—");
    }
    drawTimeline(summary);
    if ((summary.status === "running" || summary.status === "waiting_holes") &&
        (summary.execution === "local" || summary.execution === "other_session")) {
      liveTimer = setTimeout(() => inspect(selected, true), 3000);
    }
  }
  function inspect(runId, background = false) {
    if (origin === undefined || (pending !== undefined && (background || !backgroundRequest))) return;
    clearTimeout(timer);
    clearTimeout(liveTimer);
    const id = pending = ++sequence;
    backgroundRequest = background;
    if (!background) {
      refresh.disabled = chooser.disabled = true;
      set("notice", "Обновление…");
    }
    const args = {};
    if (runId) args.run_id = runId;
    if (workspace) args.workspace = workspace;
    timer = setTimeout(() => finish(), 10000);
    send({ id, method: "tools/call", params: { name: "workflow_inspect", arguments: args } });
  }
  modeButton.addEventListener("click", () => requestDisplayMode(otherMode()));
  refresh.addEventListener("click", () => inspect(selected));
  chooser.addEventListener("change", () => inspect(chooser.value));
  function receive(event) {
    if (event.source !== window.parent || (origin !== undefined && event.origin !== origin)) return;
    const message = event.data;
    if (message?.jsonrpc !== "2.0") return;
    if (origin === undefined) {
      if (message.id !== 1 || message.result?.protocolVersion !== version) return;
      origin = event.origin;
      updateDisplayMode(message.result.hostContext);
      send({ method: "ui/notifications/initialized" });
      if (typeof ResizeObserver === "function") {
        observer = new ResizeObserver(reportSize);
        observer.observe(document.body);
      }
      return;
    }
    if (message.method === "ui/resource-teardown" && message.id !== undefined) {
      observer?.disconnect();
      clearTimeout(timer);
      clearTimeout(liveTimer);
      clearTimeout(displayTimer);
      window.removeEventListener("message", receive);
      send({ id: message.id, result: {} });
    } else if (message.method === "ping" && message.id !== undefined) {
      send({ id: message.id, result: {} });
    } else if (message.method === "ui/notifications/host-context-changed") {
      updateDisplayMode(message.params);
    } else if (message.method === "ui/notifications/tool-input") {
      const args = message.params?.arguments;
      workspace = typeof args?.workspace === "string" ? args.workspace : undefined;
      if (args?.fullscreen === true && !requestedFullscreenOnOpen) {
        requestedFullscreenOnOpen = true;
        requestDisplayMode("fullscreen");
      }
    } else if (displayRequest && message.id === displayRequest.id) {
      finishDisplayRequest(message.result?.mode);
    } else if (message.method === "ui/notifications/tool-result" && pending === undefined) {
      finish(message.params);
    } else if (pending !== undefined && message.id === pending) {
      finish(message.result);
    }
  }
  window.addEventListener("message", receive);
  send({
    id: 1, method: "ui/initialize",
    params: {
      protocolVersion: version,
      appInfo: { name: "Project workflows", version: "5.0.0" },
      appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
    },
  });
})();`;

const scriptHash = createHash("sha256").update(bridge).digest("base64");

export const MCP_APP_CONTENT = {
  ...MCP_APP_RESOURCE,
  _meta: {
    ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } },
    "openai/ui": { availableDisplayModes: ["inline", "fullscreen"], preferredDisplayMode: "inline" },
  },
  text: `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Запуски проекта</title>
<style>
:root{color-scheme:light dark;font:14px/1.5 system-ui,sans-serif}
body{margin:0;padding:14px;box-sizing:border-box;color:CanvasText;background:Canvas}
[hidden]{display:none!important}header{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.header-actions{display:flex;flex-wrap:wrap;gap:8px}
h1{font-size:1.16rem;margin:0;font-weight:650}p{margin:.45rem 0}code{overflow-wrap:anywhere}
button,select{font:inherit;color:CanvasText;background:Canvas;border:1px solid GrayText;border-radius:6px;min-height:36px;padding:4px 10px}
button:focus-visible,select:focus-visible{outline:2px solid Highlight;outline-offset:3px}button:disabled,select:disabled{color:GrayText}
label{display:grid;gap:4px;margin:.7rem 0}select{width:100%;min-width:0;text-overflow:ellipsis}
#notice:empty,#mode-notice:empty{margin:0}#summary{border-top:1px solid color-mix(in srgb,CanvasText 23%,Canvas);margin-top:.7rem;padding-top:.45rem}
.meta{font-size:.86rem}dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(6.7rem,1fr));gap:.6rem;margin:.75rem 0}
dt{font-size:.84rem}dd{margin:0;font-size:1.1rem;font-variant-numeric:tabular-nums;font-weight:650}
#progress{margin-block:12px;max-height:300px;overflow:auto;scrollbar-gutter:stable}
body[data-display-mode=fullscreen] #progress{max-height:none}
#progress h2{font-size:1rem;margin:0 0 7px}
#timeline{list-style:none;padding-inline-start:14px;margin:0 2px 0 5px;border-inline-start:2px solid color-mix(in srgb,CanvasText 23%,Canvas)}
.phase{position:relative;padding:0 0 12px;overflow-wrap:anywhere}.phase:last-child{padding-bottom:0}
.phase::before{content:"";position:absolute;inset-inline-start:-19px;top:7px;width:7px;height:7px;border-radius:50%;background:Highlight;outline:2px solid Canvas}
.phase-heading{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:3px 8px;font-size:.96rem;margin:0;font-weight:650}
.phase-state{font-size:.79rem;font-weight:500;white-space:nowrap}.phase-state[data-state=active]{color:LinkText}
.dependencies{margin:.12rem 0}.phase-agents{display:flex;flex-wrap:wrap;gap:4px;list-style:none;padding:0;margin:5px 0 0}
.agent{padding:1px 6px;border-radius:4px;border:1px solid color-mix(in srgb,CanvasText 30%,Canvas);font-size:.8rem}
.agent[data-state=running]{border-color:LinkText}.agent[data-state=errored]{border-color:Crimson}
</style></head>
<body><main><header><h1>Запуски проекта</h1><div class="header-actions"><button id="display-mode" type="button" hidden>Развернуть</button><button id="refresh" type="button" disabled>Обновить</button></div></header>
<p id="mode-notice" role="status"></p>
<p id="notice" role="status">Загрузка сведений о запуске…</p>
<label id="run-picker" hidden>Запуск<select id="runs" disabled></select></label>
<div id="summary" hidden><p><strong id="message" aria-live="polite"></strong> · <span id="execution"></span></p><p class="meta"><code id="run-id"></code></p>
<dl><div><dt>Фазы</dt><dd id="phases"></dd></div><div><dt>Запросы агентам</dt><dd id="agents"></dd></div>
<div><dt>Вопросы</dt><dd id="questions"></dd></div><div><dt>Продолжения</dt><dd id="continuations"></dd></div>
<div><dt>Материалы</dt><dd id="artifacts"></dd></div></dl>
<section id="progress" aria-labelledby="progress-title" tabindex="0" hidden><h2 id="progress-title">Ход выполнения</h2><ol id="timeline"></ol><p id="timeline-limit" class="meta" hidden>Полный список этапов и запросов доступен в мониторе.</p></section>
<p class="meta">Живой монитор и материалы доступны через <code>workflow_view</code>.</p></div></main>
<script>${bridge}</script></body></html>`,
};
