import { createHash } from "node:crypto";
import type { ActivityStore } from "./activity.js";
import { GRAPH, RUN_TABLE, THEME_BUTTON, TIMELINE, UI_CSS, mountWorkflowUI } from "./workflow-ui.mjs";
import type { RunMeta, UsageBreakdown, WfRun } from "./engine.js";
import type { PhaseGraph } from "./graph.js";
import { shortHash, truncate } from "./util.js";

export const MCP_APP_EXTENSION = "io.modelcontextprotocol/ui";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const MCP_APP_RESOURCE = {
  uri: "ui://codex-dynamic-workflows/run/v7.html",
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

type RunRow = Pick<RunMeta, "id" | "name" | "status" | "pauseState" | "createdAt" | "progress" | "estimatedUSD">;
const pauseState = (meta: RunRow) => meta.pauseState === "pausing" || meta.pauseState === "paused" ? meta.pauseState : undefined;
const number = (value?: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function tableRow(meta: RunRow) {
  const { id, name, status, createdAt, estimatedUSD, progress } = meta;
  const stats: RunMeta["progress"] = progress && number(progress.total) !== undefined && number(progress.usage) !== undefined
    ? { total: progress.total, done: number(progress.done), failed: number(progress.failed), usage: progress.usage } : undefined;
  return {
    run_id: id, name: truncate(name, 160), status, pauseState: pauseState(meta),
    createdAt: Number.isFinite(Date.parse(createdAt)) ? new Date(createdAt).toISOString() : undefined,
    estimatedUSD: Number.isFinite(estimatedUSD) ? estimatedUSD : undefined,
    progress: stats,
  };
}

export const inspectionId = (id: string) => shortHash(id, 20);

function inspectionMetrics(monitor: ReturnType<ActivityStore["snapshot"]>, usage: UsageBreakdown, ids: Map<string, string>) {
  const project = ({ phase, visitId, model, tokens, cachedTokens }: UsageBreakdown["byPhase"][number]) => ({
    phase: phase ? ids.get(phase) : undefined,
    visitId: typeof visitId === "string" ? inspectionId(visitId) : undefined,
    model: typeof model === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(model) ? model : undefined,
    tokens: number(tokens), cachedTokens: number(cachedTokens),
  });
  const attempts = monitor.attempts.slice(-96).map(row => ({
    ...project(row), executionId: inspectionId(row.executionId), askId: inspectionId(row.askId),
    attempt: row.attempt, state: row.state,
    queuedMs: number(row.queuedMs), startMs: number(row.startMs), endMs: number(row.endMs),
  }));
  const byPhase = usage.byPhase.filter(row => !row.phase || ids.has(row.phase)).map(project);
  const byVisit = usage.byVisit.slice(-128).map(project);
  const byModel = usage.byModel.slice(-16).map(project);
  return {
    truncated: monitor.attemptsDiscarded > 0 || monitor.attempts.length > attempts.length ||
      usage.byPhase.length > byPhase.length || usage.byVisit.length > byVisit.length || usage.byModel.length > byModel.length,
    data: attempts.length || byModel.length ? {
      attempts, usageBreakdown: { tokens: usage.tokens, cachedTokens: usage.cachedTokens, byPhase, byVisit, byModel },
    } : {},
  };
}

interface PhaseVisit {
  name: string;
  historical: boolean;
  loop?: number;
  iteration?: number;
  loopPath?: { loop: number; iteration: number }[];
  visitId?: string;
  previousVisitId?: string;
  parentVisitId?: string;
  branchId?: string;
  exitReason?: string;
}

export function inspectionResult(run: WfRun | undefined, recent: RunRow[]) {
  const runs = recent.map(tableRow);
  if (!run) return { text: "There are no workflow runs in this project yet.", structuredContent: { runs } };
  const snapshot = run.snapshot();
  const monitor = snapshot.monitor as ReturnType<ActivityStore["snapshot"]>;
  const graph = snapshot.phaseGraph as Pick<PhaseGraph, "edges"> & { nodes: (PhaseGraph["nodes"][number] & { state: string })[] };
  const labels = new Map(graph.nodes.map((node) => [node.id, truncate(node.label, 120)]));
  const phases = graph.nodes.slice(0, 16);
  const ids = new Map(phases.map((phase, index) => [phase.id, String(index)]));
  const instances = snapshot.phaseInstances as PhaseVisit[];
  const visits = instances.filter(item => !item.historical && (item.visitId || item.iteration !== undefined) && ids.has(item.name));
  const agents = monitor.agents.slice(-48);
  const agentSummary = (agent: typeof agents[number] & { visitId?: string }) => ({
    name: truncate(agent.agent, 96), state: agent.state, attempt: agent.attempt,
    replayed: agent.history === "replayed" || undefined,
    askId: inspectionId(agent.id), visitId: agent.visitId && inspectionId(agent.visitId),
  });
  const timeline = phases.map((phase) => ({
    phaseId: ids.get(phase.id),
    label: labels.get(phase.id)!,
    state: phase.state,
    dependencies: graph.edges.filter((edge) => edge.to === phase.id && labels.has(edge.from))
      .slice(0, 6).map((edge) => ({ label: labels.get(edge.from)!, kind: edge.kind })),
    agents: agents.filter((agent) => agent.phase === phase.id).map(agentSummary),
  }));
  const ungrouped = agents.filter((agent) => !agent.phase || !labels.has(agent.phase));
  if (ungrouped.length) timeline.push({ phaseId: undefined, label: "Запросы вне этапов", state: "", dependencies: [], agents: ungrouped.map(agentSummary) });
  const diagram = {
    nodes: phases.map((phase, index) => ({
      id: String(index), label: timeline[index].label, state: phase.state,
      writeWaits: phase.writeWaits?.slice(-128).map(inspectionId),
      agentCount: new Set(timeline[index].agents.map(agent => agent.name)).size,
      hint: phase.branches?.length ? "Ветвление" : undefined,
    })),
    edges: graph.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to))
      .map(edge => ({ from: ids.get(edge.from), to: ids.get(edge.to), kind: edge.kind })),
    visits: visits.slice(-128).map(({ name, loop, iteration, loopPath, visitId, previousVisitId, parentVisitId, branchId, exitReason }) => ({
      name: ids.get(name), loop: loop === undefined ? undefined : Number(loop), iteration: iteration === undefined ? undefined : Number(iteration),
      loopPath: loopPath?.map(step => ({ loop: Number(step.loop), iteration: Number(step.iteration) })),
      visitId: visitId && inspectionId(visitId),
      previousVisitId: previousVisitId && inspectionId(previousVisitId),
      parentVisitId: parentVisitId && inspectionId(parentVisitId),
      branchId: branchId?.match(/^(?:if-\d+-(?:then|else)|switch-\d+-(?:case-\d+|default))$/)?.[0],
      exitReason: exitReason?.match(/^(?:break|continue|condition|return|error)$/)?.[0],
    })),
  };
  const metrics = inspectionMetrics(monitor, snapshot.usageBreakdown as UsageBreakdown, ids);
  const timelineTruncated = metrics.truncated || visits.length > 128 || graph.nodes.length > phases.length || monitor.agents.length > agents.length || monitor.agentsDiscarded > 0;
  const counts = (value: unknown) => Array.isArray(value) ? value.length : 0;
  const patch = snapshot.integration;
  const summary = {
    run_id: run.id,
    name: truncate(run.meta.name, 160),
    status: run.meta.status,
    pauseState: pauseState(run.meta),
    integration: patch && ["approved", "rejected", "blocked", "conflict", "empty", "applied", "unknown"].includes(patch.status)
      ? { status: patch.status, fileCount: counts(patch.files), digest: patch.digest?.match(/^[a-f0-9]{64}$/)?.[0].slice(0, 12) }
      : undefined,
    execution: snapshot.execution,
    phases: counts(snapshot.phases),
    questions: counts(snapshot.questions),
    continuations: counts(snapshot.holes),
    artifacts: counts(snapshot.artifacts),
    agents: monitor.agents.length + monitor.agentsDiscarded,
  };
  let current = runs.find(item => item.run_id === run.id);
  if (!current) {
    current = tableRow(run.meta);
    runs.push(current);
  }
  if (run.meta.status === "running") current.progress ??= snapshot.progress as RunMeta["progress"];
  const { forecast } = run.meta;
  const sample = forecast?.historical;
  const comparison = forecast && {
    durationMs: number(snapshot.durationMs as number),
    forecast: {
      minutes: number(forecast.minutes), tokens: number(forecast.tokens),
      historical: sample && {
        count: number(sample.count), p50Ms: number(sample.p50Ms), p50Tokens: number(sample.p50Tokens),
        p90Ms: number(sample.p90Ms), p90Tokens: number(sample.p90Tokens),
      },
    },
  };
  return {
    text: JSON.stringify(summary, null, 2) + "\nFor the live monitor and artifacts, use workflow_view with run_id " + run.id + ".",
    structuredContent: { ...summary, runs, timeline, timelineTruncated, diagram, ...metrics.data, ...comparison },
  };
}

const bridge = `(() => {
  if (window.parent === window) return;
  const ui = (${mountWorkflowUI.toString()})(document, window);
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
  const { agentStates } = ui;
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
  const table = element("history-runs");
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
  let tableKey, diagramKey, drawProgress;
  function drawGraph(summary) {
    const diagram = summary.diagram || { nodes:[], edges:[] };
    element("diagram").hidden = !diagram.nodes.length;
    const estimate = summary.runs.find(run => run.run_id === selected)?.estimatedUSD;
    const key = JSON.stringify([selected, diagram, summary.timeline, summary.timelineTruncated, summary.attempts, summary.usageBreakdown, estimate]);
    if (diagramKey === key) return;
    diagramKey = key;
    function detail() {
      const node = diagram.nodes.find(n => n.id === ui.selection.phaseId);
      const stage = node && summary.timeline.find(p => p.phaseId === node.id);
      const agents = stage?.agents.filter(a => ui.matches(stage.phaseId, a.visitId));
      set("phase-detail", stage ? [stage.label, ui.matches(stage.phaseId) && phaseStates[stage.state], ui.writeWait(node), node.hint, ...agents.map(a => a.name + " · " + ui.agentStatus(a))].filter(Boolean).join(" · ")
        : "Выберите фазу для просмотра запросов.");
    }
    const calls = (summary.timeline || []).flatMap(p => p.agents.map(a => ({ ...a, phaseId:p.phaseId })));
    drawProgress = () => {
      const inline = displayMode !== "fullscreen" || (!summary.attempts?.length && calls.some(call => !call.askId));
      ui.progress({ ...diagram, calls, attempts:summary.attempts, estimatedUSD:estimate, usageBreakdown:summary.usageBreakdown,
        truncated:summary.timelineTruncated, inline });
      element("progress").hidden = !summary.timeline?.length && element("gantt").hidden && element("usage-breakdown").hidden;
      element("timeline").hidden = !element("gantt").hidden;
      element("timeline-limit").hidden = !summary.timelineTruncated || element("timeline").hidden;
      if (!element("timeline").hidden) drawTimeline(summary);
    };
    ui.graph(diagram, {
      runId: selected, truncated:summary.timelineTruncated, detail,
      calls,
      agentCount: count => "Агенты " + count,
      select: () => { detail(); drawProgress(); },
    });
    detail();
    drawProgress();
  }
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
    drawProgress?.();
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
  const statusLabel = ({ status, pauseState }) => {
    const label = Object.hasOwn(statuses, status) ? statuses[status] : "Статус неизвестен";
    if (!pauseState) return label;
    const queue = pauseState === "pausing" ? "Пауза очереди · Завершаются операции" : "Очередь на паузе";
    return status === "running" ? queue : label + " · " + queue;
  };
  function drawTimeline(summary) {
    const stages = summary.timeline || [];
    const timeline = element("timeline");
    const focused = timeline.contains(document.activeElement) && document.activeElement.dataset.ask;
    const rows = stages.flatMap(phase => {
      const agents = phase.agents.filter(agent => ui.matches(phase.phaseId, agent.visitId));
      if (!agents.length && !ui.matches(phase.phaseId)) return [];
      const row = item("li", "", "phase");
      const heading = item("h3", "", "phase-heading");
      heading.append(item("span", phase.label));
      if (ui.matches(phase.phaseId) && Object.hasOwn(phaseStates, phase.state)) {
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
      if (agents.length) {
        const requests = item("ul", "", "phase-agents");
        for (const agent of agents) {
          const state = Object.hasOwn(agentStates, agent.state) ? agent.state : "unknown";
          const entry = item("li", "");
          const request = item(agent.askId && phase.phaseId ? "button" : "span", agent.name + " · " + ui.agentStatus(agent), "agent");
          request.dataset.state = state;
          if (agent.askId && phase.phaseId) {
            request.type = "button";
            request.dataset.ask = agent.askId;
            request.setAttribute("aria-pressed", String(agent.askId === ui.selection.askId));
            request.addEventListener("click", () => ui.select({
              phaseId:phase.phaseId, visitId:agent.visitId, askId:agent.askId,
            }, true));
          }
          entry.append(request);
          requests.append(entry);
        }
        row.append(requests);
      }
      return row;
    });
    timeline.replaceChildren(...(rows.length ? rows : [item("li", "В снимке нет запросов по выбранному фильтру.", "meta")]));
    if (focused) Array.from(timeline.querySelectorAll("button")).find(b => b.dataset.ask === focused)?.focus({ preventScroll:true });
  }
  function finish(result) {
    clearTimeout(timer);
    clearTimeout(liveTimer);
    pending = undefined;
    backgroundRequest = false;
    refresh.disabled = false;
    table.setAttribute("aria-busy", "false");
    const summary = result?.structuredContent;
    if (result?.isError || !Array.isArray(summary?.runs)) {
      set("notice", "Не удалось обновить сведения. Попробуйте ещё раз.");
      return;
    }
    selected = typeof summary.run_id === "string" ? summary.run_id : undefined;
    const key = JSON.stringify([selected, summary.runs]);
    if (key !== tableKey) {
      const focused = table.contains(document.activeElement) && document.activeElement.dataset.run;
      table.replaceChildren(...summary.runs.map(run =>
        ui.row(run, run.run_id === selected, inspect, statusLabel(run))));
      if (focused) Array.from(table.querySelectorAll("button")).find(b => b.dataset.run === focused)?.focus({ preventScroll: true });
      tableKey = key;
    }
    element("run-picker").hidden = !summary.runs.length;
    element("summary").hidden = !selected;
    set("notice", selected ? "" : "В этом проекте пока нет запусков.");
    if (!selected) return;
    set("run-id", selected);
    set("run-name", summary.name);
    set("message", statusLabel(summary));
    set("execution", Object.hasOwn(execution, summary.execution) ? execution[summary.execution] : "Не подтверждено");
    for (const key of ["phases", "questions", "continuations", "artifacts", "agents"]) {
      set(key, Number.isSafeInteger(summary[key]) && summary[key] >= 0 ? summary[key] : "—");
    }
    ui.integration(summary.integration);
    ui.forecast(summary.forecast, summary.durationMs, summary.runs.find(run => run.run_id === selected)?.progress?.usage);
    drawGraph(summary);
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
      refresh.disabled = true;
      table.setAttribute("aria-busy", "true");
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
      appInfo: { name: "Project workflows", version: "7.0.0" },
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
:root{--font:"Segoe UI",system-ui,sans-serif;font:14px/1.5 var(--font)}
body{margin:0;padding:14px;box-sizing:border-box;color:var(--fg);background:var(--surface)}
[hidden]{display:none!important}header{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.header-actions{display:flex;flex-wrap:wrap;gap:8px}
h1{font-size:1.16rem;margin:0;font-weight:650}p{margin:.45rem 0}code{overflow-wrap:anywhere}
button{font:inherit;cursor:pointer;color:var(--fg);background:var(--surface);border:1px solid var(--border);border-radius:6px;min-height:36px;padding:4px 10px}
button:focus-visible{outline:2px solid Highlight;outline-offset:3px}button:disabled{color:GrayText}
#notice:empty,#mode-notice:empty{margin:0}#summary{border-top:1px solid var(--border);margin-top:.7rem;padding-top:.45rem}
.meta{font-size:.86rem}dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(6.7rem,1fr));gap:.6rem;margin:.75rem 0}
dt{font-size:.84rem}dd{margin:0;font-size:1.1rem;font-variant-numeric:tabular-nums;font-weight:650}
#progress{margin-block:12px;max-height:300px;overflow:auto;scrollbar-gutter:stable}
body[data-display-mode=fullscreen] #progress{max-height:none}
#progress h2{font-size:1rem;margin:0 0 7px}
#timeline{list-style:none;padding-inline-start:14px;margin:0 2px 0 5px;border-inline-start:2px solid var(--border)}
.phase{position:relative;padding:0 0 12px;overflow-wrap:anywhere}.phase:last-child{padding-bottom:0}
.phase::before{content:"";position:absolute;inset-inline-start:-19px;top:7px;width:7px;height:7px;border-radius:50%;background:var(--accent);outline:2px solid var(--surface)}
.phase-heading{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:3px 8px;font-size:.96rem;margin:0;font-weight:650}
.phase-state{font-size:.79rem;font-weight:500;white-space:nowrap}.phase-state[data-state=active]{color:var(--accent)}
.dependencies{margin:.12rem 0}.phase-agents{display:flex;flex-wrap:wrap;gap:4px;list-style:none;padding:0;margin:5px 0 0}
.agent{padding:1px 6px;border-radius:4px;border:1px solid var(--border);font-size:.8rem}
.agent[data-state=running]{border-color:var(--accent)}.agent[data-state=errored]{border-color:var(--danger)}
.agent[aria-pressed=true]{border-color:var(--accent);background:var(--tint)}
${UI_CSS}
#run-id,.meta,dt,#phase-detail{color:var(--muted)}
#phase-detail{font-size:13px;overflow-wrap:anywhere;white-space:pre-line}
#diagram h2{font-size:1rem;margin:14px 0 0}
#run-name{font-size:1.16rem;margin:8px 0;overflow-wrap:anywhere}
button:hover{background:var(--tint)}
</style></head>
<body><main><header><h1>Запуски проекта</h1><div class="header-actions"><button id="display-mode" type="button" hidden>Развернуть</button><button id="refresh" type="button" disabled>Обновить</button>${THEME_BUTTON}</div></header>
<p id="mode-notice" role="status"></p>
<p id="notice" role="status">Загрузка сведений о запуске…</p>
<section id="run-picker" hidden>${RUN_TABLE}</section>
<div id="summary" hidden><h2 id="run-name"></h2><p><strong id="message" aria-live="polite"></strong> · <span id="execution"></span></p><p class="meta"><code id="run-id"></code></p>
<dl><div><dt>Фазы</dt><dd id="phases"></dd></div><div><dt>Запросы агентам</dt><dd id="agents"></dd></div>
<div><dt>Вопросы</dt><dd id="questions"></dd></div><div><dt>Продолжения</dt><dd id="continuations"></dd></div>
<div><dt>Материалы</dt><dd id="artifacts"></dd></div></dl>
<p id="integration" role="status" hidden></p>
<table id="forecast" aria-label="Прогноз и факт" hidden></table>
<section id="diagram" hidden><h2>Граф фаз</h2>${GRAPH}<div id="phase-detail" aria-live="polite"></div></section>
<section id="progress" aria-labelledby="progress-title" tabindex="0" hidden><h2 id="progress-title">Ход выполнения</h2>${TIMELINE}<ol id="timeline"></ol><p id="timeline-limit" class="meta" hidden>Полный список этапов, попыток и запросов доступен в мониторе.</p></section>
<p class="meta">Живой монитор и материалы доступны через <code>workflow_view</code>.</p></div></main>
<script>${bridge}</script></body></html>`,
};
