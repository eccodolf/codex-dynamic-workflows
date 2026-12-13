export const THEME_BUTTON = `<button type="button" id="theme-toggle" aria-label="Включить светлую тему">
<svg id="theme-icon" width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
<mask id="moon"><rect width="24" height="24" fill="white"/><circle cx="18" cy="6" r="8" fill="black"/></mask>
<circle class="disc" cx="12" cy="12" r="9" mask="url(#moon)"/>
<path class="rays" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>
</svg></button>`;
export const RUN_TABLE = `<div class="run-table" tabindex="0" role="region" aria-label="Запуски проекта">
<table><thead><tr><th scope="col">Запуск</th><th scope="col">Статус</th><th scope="col" title="Выполнено запросов из общего числа">Запросы</th>
<th scope="col">Токены</th><th scope="col" title="Предварительная оценка по тарифу API GPT-5.4">План, $</th>
<th scope="col">Создан</th></tr></thead><tbody id="history-runs"></tbody></table></div>
<p class="table-note">План в USD — справочный эквивалент по тарифу API GPT-5.4. Списание в Codex может отличаться.</p>`;
export const GRAPH = `<div class="graph-board">
<div class="graph-toolbar">
<div role="group" aria-label="Режим графа"><button id="graph-plan" type="button">План</button><button id="graph-actual" type="button">Факт</button></div>
<span id="graph-note" role="status"></span><button id="graph-reset" type="button" hidden>Сбросить фильтр</button>
</div>
<div id="passes" role="group" aria-label="Проходы цикла" hidden></div>
<div id="graph" class="graph-wrap" aria-label="Граф фаз"></div>
<div id="visit-choices" class="graph-toolbar" role="group" aria-label="Вызовы выбранной фазы" hidden></div>
<div class="pass-footer" hidden><div id="route" aria-live="polite"></div><button id="next-pass" type="button"></button></div>
</div>`;
export const TIMELINE = `<div id="gantt" role="group" aria-label="Время запросов" hidden></div>
<div id="usage-breakdown" hidden><div id="usage-total"></div>
<details><summary>Расход по фазам, вызовам и моделям</summary><div id="usage-groups"></div></details></div>`;
export const UI_CSS = `
:root{color-scheme:dark;--bg:#191b20;--surface:#1d1f24;--fg:#e7eaf0;--muted:#aeb7c5;--border:#373c45;--edge:#606979;--dots:#303640;--accent:#acb7ff;--success:#76d7ac;--warn:#ffb26b;--danger:#ff909a;
--success-bg:color-mix(in srgb,var(--success) 8%,var(--surface));--warn-bg:color-mix(in srgb,var(--warn) 9%,var(--surface));--danger-bg:color-mix(in srgb,var(--danger) 9%,var(--surface));--tint:color-mix(in srgb,var(--accent) 9%,var(--surface))}
:root[data-theme=light]{color-scheme:light;--bg:#f6f7fa;--surface:#fff;--fg:#212734;--muted:#5e6876;--border:#dce1e8;--edge:#a5afbe;--dots:#dce1e8;--accent:#4055bc;--success:#126c51;--warn:#a45114;--danger:#ac313a}
#theme-toggle{display:grid;place-items:center;min-height:36px;width:36px;height:36px;flex-shrink:0;padding:0;border:1px solid var(--border);border-radius:50%;color:var(--fg);background:var(--surface);cursor:pointer}
#theme-toggle:hover{background:var(--tint);color:var(--accent)}
#theme-icon{view-transition-name:theme-icon;overflow:visible}
#theme-icon .rays{opacity:0;transform:rotate(-60deg) scale(.5)}
#theme-icon .disc,#theme-icon .rays{transform-origin:12px 12px}
[data-theme=light] #theme-icon .rays{opacity:1;transform:none}
[data-theme=light] #theme-icon .disc{transform:scale(.6)}
[data-theme=light] #moon circle{transform:translate(6px,-6px)}
::view-transition-old(root),::view-transition-new(root){animation:none;mix-blend-mode:normal}
@media(prefers-reduced-motion:no-preference){
  #theme-icon .rays,#theme-icon .disc,#moon circle{transition:transform .4s ease,opacity .28s}
  ::view-transition-new(theme-icon){animation:turn .46s ease-out}
  ::view-transition-old(theme-icon){animation:turn .28s reverse both}
}
@keyframes turn{from{transform:rotate(-90deg) scale(.45);opacity:0}to{transform:none;opacity:1}}
#integration{padding:10px 14px;border-inline-start:3px solid var(--accent);border-radius:4px;background:var(--tint);overflow-wrap:anywhere}
#integration[data-state=applied]{border-color:var(--success);background:var(--success-bg)}
#integration[data-state=unknown],#integration[data-state=conflict],#integration[data-state=blocked],#integration[data-state=rejected]{border-color:var(--warn);background:var(--warn-bg)}
.run-table{max-height:370px;overflow:auto;scrollbar-width:thin;margin-top:12px;border:1px solid var(--border);border-radius:10px}
.run-table table{table-layout:auto;border-collapse:separate;border-spacing:0;width:100%;font-size:13px;font-variant-numeric:tabular-nums;line-height:1.4;text-align:left;background:var(--surface)}
.run-table :is(td,th){border-bottom:0;padding:10px 14px;white-space:nowrap;vertical-align:middle}
.run-table th{position:sticky;top:0;z-index:1;background:var(--bg);color:var(--muted);font-size:12px;font-weight:600}
.run-table td{border-top:1px solid var(--border)}
.run-table td:first-child{width:44%;min-width:175px;max-width:390px;white-space:normal;overflow-wrap:anywhere}
.run-table td:nth-child(4),.run-table td:nth-child(5),.run-table th:nth-child(4),.run-table th:nth-child(5){text-align:right}
.run-table tr:hover,.run-table tr:focus-within,.run-table tr.current{background:var(--tint)}
.run-table .current td:first-child{box-shadow:inset 3px 0 var(--accent)}
.run-table .run-title{font:inherit;font-weight:600;white-space:normal;text-align:left;background:none;border:0;padding:0;min-height:0;color:var(--fg);cursor:pointer;overflow-wrap:anywhere;text-decoration:none}
.run-table .run-title:hover{color:var(--accent);text-decoration:underline}
.run-table code,.run-table time,.table-note{font-size:11.5px;color:var(--muted)}
.run-table code{display:block;margin-top:3px}
.run-table .chip{display:inline-flex;align-items:center;gap:6px;border:1px solid color-mix(in srgb,currentColor 45%,transparent);padding:3px 8px;border-radius:20px;font-size:12px;color:var(--muted)}
.run-table .chip::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor}
.run-table [data-state=completed]{color:var(--success)}
.run-table [data-state=running]{color:var(--accent)}
.run-table [data-state=awaiting_confirmation],.run-table [data-state=waiting_holes],.run-table [data-state=stopped]{color:var(--warn)}
.run-table [data-state=errored],.run-table .failed{color:var(--danger)}
.run-table progress{display:block;height:4px;width:64px;accent-color:var(--success);margin-top:5px;border:none;border-radius:2px;overflow:hidden}
.run-table progress::-webkit-progress-bar{background:var(--border)}
.run-table progress::-webkit-progress-value{background:var(--success)}
.table-note{margin:8px 0 12px}
#forecast{width:100%;margin:12px 0 20px;table-layout:auto;border-collapse:collapse;font-size:13px;font-variant-numeric:tabular-nums}
#forecast :is(th,td){text-align:right;padding:7px 10px;border-bottom:1px solid var(--border);overflow-wrap:anywhere}
#forecast th:first-child{text-align:left}
#forecast th{font-weight:500;color:var(--muted)}
#forecast .actual :is(td,th){background:var(--tint);color:var(--fg);font-weight:600}
.graph-board{margin-block:12px;border:1px solid var(--border);border-radius:12px;background:var(--surface);overflow:hidden}
.graph-toolbar,.graph-toolbar [role=group]{display:flex;align-items:center;gap:6px}
.graph-toolbar{padding:10px 14px;flex-wrap:wrap;border-bottom:1px solid var(--border)}
.graph-toolbar button{min-height:36px;font-size:13px;padding:6px 12px}
.graph-toolbar [aria-pressed=true]{color:var(--accent);border-color:var(--accent);background:var(--tint)}
#graph-note{flex:1 1 150px;color:var(--muted);font-size:12px;margin-inline:6px}
#visit-choices{flex-wrap:nowrap;overflow:auto;white-space:nowrap;border:0;border-top:1px solid var(--border)}
.graph-wrap{overflow:auto;max-height:65vh;background:radial-gradient(var(--dots) .85px,transparent 1px) 0 0/15px 15px var(--bg)}
.phase-svg{display:block;margin-inline:auto;max-width:none}
.phase-svg .edge{stroke:var(--edge);stroke-width:1.7;fill:none;stroke-dasharray:4 4}
.phase-svg .edge.traced{stroke:var(--success);stroke-width:2.1;stroke-dasharray:none}
.phase-svg .edge.traced.stream,.phase-svg .edge.traced.visit{stroke-dasharray:5 4}
.phase-svg .edge.loop.traced{stroke:var(--accent)}
.phase-svg .loop-label{font:500 12px var(--font);fill:var(--accent)}
.phase-node{cursor:pointer;--tone:var(--edge);--fill:var(--surface)}
.phase-node rect{fill:var(--fill);stroke:color-mix(in srgb,var(--tone) 65%,var(--surface));stroke-width:1.1}
.phase-node.active,.phase-node.settled.entry{--tone:var(--accent);--fill:var(--tint)}
.phase-node.settled{--tone:var(--success);--fill:var(--success-bg)}
.phase-node.waiting,.phase-node.stopped,.phase-node.returning{--tone:var(--warn);--fill:var(--warn-bg)}
.phase-node:focus-visible rect,.phase-node.selected rect{stroke:var(--accent);stroke-width:2.5}
.phase-node text{fill:var(--fg);font:600 13px var(--font)}
.phase-node .node-status{fill:var(--tone);font:12px var(--font)}
.phase-node.pending text{fill:var(--muted)}
#passes,.pass-footer{display:flex;align-items:center;gap:8px;padding:12px 14px}
#passes{overflow:auto;border-bottom:1px solid var(--border);scrollbar-width:thin}
#passes button,.pass-footer button{font:500 13px var(--font);background:var(--surface);color:var(--fg);border:1px solid var(--border);border-radius:8px;cursor:pointer;padding:9px 11px;min-height:36px;white-space:nowrap}
#passes button:first-child{flex:0 0 auto}
#passes button{display:flex;align-items:center;justify-content:space-between;gap:14px;flex:1}
#passes span{font-size:12px;color:var(--warn)}
#passes span.last{color:var(--muted)}
#passes [aria-pressed=true],#passes button:hover{border-color:var(--accent);background:var(--tint)}
#passes [aria-pressed=true]{box-shadow:inset 0 0 0 1px var(--accent)}
.pass-footer{justify-content:space-between;flex-wrap:wrap;border-top:1px solid var(--border);font-size:13px}
#route{flex:1 1 190px;overflow-wrap:anywhere}
#route strong{display:block;margin-bottom:3px}
#route span{color:var(--muted)}
.pass-footer button{color:var(--surface);background:var(--fg);border:none;padding-inline:16px}
#gantt,#usage-breakdown{font-size:13px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
#gantt{margin-block:12px;max-height:430px;overflow:auto;border:1px solid var(--border);border-radius:10px;scrollbar-width:thin}
.gantt-header{position:sticky;top:0;z-index:1;background:var(--surface);color:var(--muted)}
.gantt-title,#usage-total{display:flex;flex-wrap:wrap;gap:4px 16px;align-items:center}
.gantt-title{padding:10px 14px;font-size:12px}
.gantt-title strong{color:var(--fg);font-size:14px;margin-right:auto}
.gantt-title .queue::before,.gantt-title .work::before{content:"";display:inline-block;width:14px;height:7px;margin-right:6px;border-radius:2px;background:var(--warn)}
.gantt-title .work::before{height:11px;background:var(--success);vertical-align:-1px}
.gantt-row,.gantt-axis{display:grid;grid-template-columns:24% minmax(0,1fr) 21%;gap:14px;align-items:center;padding:8px 14px}
.gantt-axis{background:var(--bg);font-size:11.5px}
.gantt-axis span:nth-child(2){display:flex;justify-content:space-between}
.gantt-axis span:last-child,.gantt-row>span:last-child{text-align:right}
.gantt-row{width:100%;border:0;border-top:1px solid var(--border);border-radius:0;text-align:left;font:inherit;color:var(--fg);scroll-margin-top:96px}
.gantt-row:hover,.gantt-row[aria-pressed=true]{background:var(--tint)}
.gantt-row[aria-pressed=true]{box-shadow:inset 3px 0 var(--accent)}
.gantt-row:focus-visible{outline:2px solid var(--accent);outline-offset:-3px}
.gantt-row small{display:block;color:var(--muted);font-size:12px}
.gantt-track{width:100%;height:36px;background:linear-gradient(to right,var(--border) 1px,transparent 1px) 0 0/25% 100%;box-shadow:inset -1px 0 var(--border)}
.gantt-queue{fill:var(--warn)}
.gantt-work{fill:var(--success)}
.gantt-row[data-state=errored] .gantt-status{color:var(--danger)}
.gantt-row[data-state=completed] .gantt-status{color:var(--success)}
.gantt-empty{padding:10px 14px;color:var(--muted)}
#usage-total{color:var(--muted)}
#usage-total strong{color:var(--fg);font-weight:600}
#usage-breakdown summary{color:var(--accent);font-size:13px;cursor:pointer;padding:8px 0}
#usage-groups{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));gap:16px;align-items:start;max-height:320px;overflow:auto}
#usage-groups table{table-layout:auto;font-size:12px;border-collapse:collapse}
#usage-groups th,#usage-groups td{text-align:right;padding:6px 8px;border-bottom:1px solid var(--border)}
#usage-groups tr>:first-child{text-align:left}
#usage-groups th{color:var(--muted)}
@media(max-width:720px){
  .gantt-row{grid-template-columns:1fr 1fr;gap:6px;padding:8px 10px;scroll-margin-top:130px}
  .gantt-row .gantt-track{grid-row:2;grid-column:1/-1;height:24px;min-height:0}
  .gantt-axis{display:block;padding:6px 10px}
  .gantt-axis>span:first-child,.gantt-axis>span:last-child{display:none}
  .gantt-title{padding:8px 10px;gap:6px 12px}
}
@media(max-width:550px){
  .run-table thead{position:absolute;clip-path:inset(100%)}
  .run-table tr{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));border-top:1px solid var(--border);padding:10px}
  .run-table tbody tr:first-child{border-top:none}
  .run-table td:first-child{width:auto;max-width:none;grid-column:1/-1}
  .run-table td:last-child{grid-row:2;grid-column:3;text-align:right}
  .run-table td:nth-child(2){grid-column:1/3;align-self:center}
  .run-table tbody td{border:0;padding:4px;white-space:normal;align-self:center}
  .run-table .chip{padding:2px 6px}
  .run-table td[data-label]::before{content:attr(data-label);display:block;font-size:11px;color:var(--muted)}
  .run-table .current td:first-child{box-shadow:none}
  .run-table tr.current{box-shadow:inset 3px 0 var(--accent)}
}
@media(max-width:680px){
  .run-table :is(td,th){padding:9px 8px}
  .run-table td:first-child{min-width:142px}
  .run-table code{font-size:10px}
  .run-table .chip{font-size:11px}
  #passes,.pass-footer{padding:10px}
}
`;
// Both clients embed this function as an isolated script. Keep its dependencies local.
export function mountWorkflowUI(document, window) {
    const $ = (id) => document.getElementById(id);
    const el = (tag, text, cls) => {
        const node = document.createElement(tag);
        if (text !== undefined)
            node.textContent = text;
        if (cls)
            node.className = cls;
        return node;
    };
    const root = document.documentElement, toggle = $("theme-toggle");
    const storageKey = "codex-workflow-theme";
    function theme(value) {
        root.dataset.theme = value;
        toggle.title = value === "dark" ? "Включить светлую тему" : "Включить тёмную тему";
        toggle.setAttribute("aria-label", toggle.title);
    }
    let saved;
    try {
        saved = window.localStorage.getItem(storageKey);
    }
    catch { /* Sandboxed app. */ }
    theme(saved === "light" ? "light" : "dark");
    toggle.addEventListener("click", () => {
        const next = root.dataset.theme === "dark" ? "light" : "dark";
        const apply = () => {
            theme(next);
            try {
                window.localStorage.setItem(storageKey, next);
            }
            catch { /* Sandboxed app. */ }
        };
        if (!document.startViewTransition || !root.animate || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
            return apply();
        const box = toggle.getBoundingClientRect();
        const x = box.left + box.width / 2, y = box.top + box.height / 2;
        const radius = Math.ceil(Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y)));
        const circle = (r) => "circle(" + r + "px at " + x + "px " + y + "px)";
        const transition = document.startViewTransition(apply);
        transition.ready.then(() => {
            root.animate({ clipPath: [circle(0), circle(radius)] }, {
                duration: 520, easing: "cubic-bezier(.3,0,.2,1)", pseudoElement: "::view-transition-new(root)",
            });
        }).catch(() => { });
    });
    function row(run, current, action, status) {
        const id = run.id ?? run.run_id;
        const tr = el("tr", undefined, current ? "current" : "");
        const title = el(typeof action === "string" ? "a" : "button", run.name, "run-title");
        title.dataset.run = id;
        if (typeof action === "string")
            title.href = action;
        else
            title.addEventListener("click", () => action(id));
        if (current)
            title.setAttribute("aria-current", "true");
        const name = el("td");
        name.append(title, el("code", id + (run.readOnly ? " · только чтение" : "")));
        const state = el("td"), chip = el("span", status, "chip");
        chip.dataset.state = run.status;
        state.append(chip);
        const p = run.progress;
        const progress = el("td", p ? (p.done ?? "—") + " / " + p.total : "—");
        if (p?.failed)
            progress.append(el("span", " · ошибок " + p.failed, "failed"));
        if (p?.total && Number.isInteger(p.done)) {
            const meter = el("progress");
            meter.setAttribute("max", p.total);
            meter.setAttribute("value", p.done);
            meter.setAttribute("aria-label", "Выполнено запросов");
            progress.append(meter);
        }
        const created = new Date(run.createdAt);
        const stamp = el("td");
        stamp.append(el("time", Number.isFinite(+created) ? created.toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" }) : "—"));
        tr.append(name, state, progress, el("td", Number.isFinite(p?.usage) ? p.usage.toLocaleString("ru-RU") : "—"), el("td", Number.isFinite(run.estimatedUSD) ? run.estimatedUSD.toFixed(4) : "—"), stamp);
        const headers = document.querySelectorAll(".run-table th");
        for (const index of [2, 3, 4])
            tr.children[index].dataset.label = headers[index].textContent;
        return tr;
    }
    function integration(patch) {
        const info = $("integration");
        const labels = {
            approved: "Общий патч одобрен. Для применения нужно подтверждение владельца.",
            rejected: "Проверяющий отклонил общий патч.",
            blocked: "Изменения выходят за разрешённую область записи.",
            conflict: "Конфликт при объединении патчей.",
            empty: "Нет изменений для применения.",
            applied: "Общий патч одобрен и применён без коммита.",
            unknown: "Результат применения неизвестен. Сверьте изменения с патчем и не повторяйте применение.",
        };
        info.hidden = !Object.hasOwn(labels, patch?.status);
        if (info.hidden)
            return;
        info.dataset.state = patch.status;
        const count = patch.fileCount ?? patch.files?.length;
        info.textContent = [labels[patch.status], count && "Файлов " + count, patch.digest?.slice(0, 12)].filter(Boolean).join(" · ");
    }
    function forecast(plan, durationMs, usage) {
        const table = $("forecast");
        table.hidden = !plan;
        table.replaceChildren();
        if (!plan)
            return;
        const { historical: sample } = plan;
        const header = el("tr");
        for (const label of [sample ? "По истории (" + sample.count + ")" : "Прогноз", "Время", "Токены"]) {
            const th = el("th", label);
            th.scope = "col";
            header.append(th);
        }
        table.append(header);
        const time = ms => !Number.isFinite(ms) ? "—" : ms < 60000 ? (ms / 1000).toLocaleString("ru-RU") + " с"
            : Math.floor(ms / 60000) + " мин " + Math.floor(ms / 1000 % 60) + " с";
        function add(label, elapsed, tokens, cls) {
            const tr = el("tr", undefined, cls);
            const name = el("th", label);
            name.scope = "row";
            tr.append(name, el("td", elapsed), el("td", Number.isFinite(tokens) ? tokens.toLocaleString("ru-RU") : "—"));
            table.append(tr);
        }
        if (sample) {
            add("Медиана (p50)", time(sample.p50Ms), sample.p50Tokens);
            if (sample.count >= 10)
                add("p90", time(sample.p90Ms), sample.p90Tokens);
        }
        else
            add("По плану", plan.minutes + " мин", plan.tokens);
        if (Number.isFinite(durationMs) || Number.isFinite(usage))
            add("Факт", time(durationMs), usage, "actual");
    }
    const svg = (tag, attrs, text) => {
        const node = document.createElementNS($("theme-icon").namespaceURI, tag);
        for (const [key, value] of Object.entries(attrs))
            node.setAttribute(key, String(value));
        if (text !== undefined)
            node.textContent = text;
        return node;
    };
    const target = $("graph"), tabs = $("passes"), next = $("next-pass");
    const states = { pending: "Ожидает", active: "В работе", settled: "Пройдена", waiting: "Нужен ответ", stopped: "Остановлено" };
    const kinds = { data: "данные", control: "ожидание", stream: "поток", loop: "повтор", visit: "переход" };
    const reasons = { continue: "следующий проход", break: "выход из цикла", condition: "условие цикла", return: "возврат результата", error: "ошибка" };
    let runId, chosen, actual, redraw, width, onSelect, scope;
    let selection = { phaseId: "" };
    function matches(phaseId, visitId) {
        return (!selection.phaseId || selection.phaseId === phaseId) && (!scope || scope.has(visitId));
    }
    function writeWait(node) {
        return node.writeWaits?.some(id => !scope || scope.has(id)) ? "Путь занят другой записью" : "";
    }
    function select(value = { phaseId: "" }, focusGraph = false) {
        selection = value;
        chosen = "all";
        if (!redraw)
            return;
        redraw();
        onSelect();
        if (focusGraph) {
            const current = target.querySelector(".selected");
            current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
            current?.focus({ preventScroll: true });
        }
    }
    if (window.ResizeObserver)
        new window.ResizeObserver(() => {
            if (redraw && width !== target.clientWidth)
                redraw();
        }).observe(target);
    function graph(data, options) {
        const { nodes } = data;
        const visits = (data.visits || []).filter(v => !v.historical);
        if (runId !== options.runId) {
            runId = options.runId;
            selection = options.initial || { phaseId: "" };
            chosen = options.initial ? "all" : undefined;
            actual = undefined;
        }
        onSelect = options.select;
        const byId = new Map(nodes.map(n => [n.id, n]));
        const byVisit = new Map(), passes = new Map(), passOf = new Map(), loops = new Map();
        for (const v of visits) {
            if (!byId.has(v.name))
                continue;
            if (v.visitId)
                byVisit.set(v.visitId, v);
            const path = v.loopPath?.length ? v.loopPath : Number.isInteger(v.iteration) ? [v] : [];
            if (!path.length)
                continue;
            const loop = path.map(p => p.loop).join(".");
            const index = path.map(p => p.iteration).join(".");
            const key = loop + "/" + index;
            if (!loops.has(loop))
                loops.set(loop, loops.size + 1);
            if (!passes.has(key))
                passes.set(key, { key, loop, index, path, visits: [] });
            const round = passes.get(key);
            round.visits.push(v);
            if (v.visitId)
                passOf.set(v.visitId, round);
        }
        const rounds = [...passes.values()];
        const latest = rounds.findLast(r => r.visits[0].visitId);
        const planned = data.edges.filter(e => byId.has(e.from) && byId.has(e.to));
        const transitions = [], roots = new Map();
        for (const v of byVisit.values()) {
            const from = byVisit.get(v.previousVisitId);
            const a = passOf.get(v.previousVisitId), b = passOf.get(v.visitId);
            // Parallel activations can share the entire loop path. Only predecessors join their markers.
            roots.set(v.visitId, (a === b && roots.get(v.previousVisitId)) || v.visitId);
            if (!from)
                continue;
            const repeat = a && b && a.path.some((step, i) => step.loop === b.path[i]?.loop && step.iteration < b.path[i].iteration);
            if (repeat)
                a.turn = from.name;
            transitions.push({ from: from.name, to: v.name, kind: repeat ? "loop" : "visit", a, b, root: roots.get(from.visitId) });
        }
        const passName = r => (loops.size > 1 ? "Цикл " + loops.get(r.loop) + " · " : "") + "Попытка " + r.index;
        const legacy = visits.some(v => !v.visitId);
        const plan = $("graph-plan"), fact = $("graph-actual"), reset = $("graph-reset");
        plan.onclick = () => { actual = false; render(); };
        fact.onclick = () => { actual = true; render(); };
        reset.onclick = () => { select(); (fact.getAttribute("aria-pressed") === "true" ? fact : plan).focus(); };
        function selectPass(key) {
            chosen = key;
            selection = { phaseId: "", visitId: passes.get(key)?.visits[0].visitId };
            render();
            onSelect();
            const button = tabs.querySelector('[aria-pressed="true"]');
            button?.focus({ preventScroll: true });
            button?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        }
        function render() {
            const round = chosen === undefined ? latest : selection.visitId ? passOf.get(selection.visitId) : passes.get(chosen);
            if (chosen === undefined)
                selection = { phaseId: "", visitId: round?.visits[0].visitId };
            // An empty set keeps unlinked legacy calls out of an explicitly selected pass.
            scope = round ? new Set(round.visits.map(v => v.visitId).filter(Boolean)) : undefined;
            if (selection.visitId && (selection.phaseId || !round))
                scope = new Set([selection.visitId]);
            const focus = byVisit.get(selection.visitId);
            const root = selection.visitId && (selection.phaseId || selection.askId || !round)
                ? roots.get(selection.visitId) ?? selection.visitId : undefined;
            const route = (round?.visits || (focus ? [focus] : [])).filter(v => !root || roots.get(v.visitId) === root);
            const active = round && new Set(route.map(v => v.name));
            const observed = actual ?? !!byVisit.size;
            const recorded = transitions.filter(e => (!root || e.root === root) &&
                (!round || (e.a === round && (e.b === round || e.kind === "loop"))));
            const repeat = round && recorded.find(e => e.kind === "loop");
            const turn = repeat?.from;
            const edges = observed ? [...new Map(recorded.map(e => [JSON.stringify([e.from, e.to, e.kind]), e])).values()] : planned;
            plan.setAttribute("aria-pressed", String(!observed));
            fact.setAttribute("aria-pressed", String(observed));
            reset.hidden = !round && !selection.phaseId && !selection.askId && !selection.visitId;
            $("graph-note").textContent = [
                observed ? "Переходы по журналу." : "Зависимости по коду.",
                options.truncated ? "Снимок неполный." : "",
                legacy ? "В старом журнале связи запросов с проходами не записаны." : "",
                selection.visitId && !byVisit.has(selection.visitId) ? "Выбранного прохода нет в снимке." : "",
            ].filter(Boolean).join(" ");
            const tab = (label, key, end, last) => {
                const button = el("button", label);
                button.type = "button";
                button.dataset.pass = key;
                button.setAttribute("aria-pressed", String(key === (round?.key ?? "all")));
                button.addEventListener("click", () => selectPass(key));
                if (end)
                    button.append(el("span", end, last ? "last" : ""));
                return button;
            };
            tabs.hidden = !rounds.length;
            const scroll = tabs.scrollLeft;
            const focusedTab = tabs.contains(document.activeElement) && document.activeElement.dataset.pass;
            tabs.replaceChildren(tab("Все фазы", "all"), ...rounds.map(r => {
                const returning = r === round ? turn : r.turn;
                const last = r === round ? route.at(-1) : r.visits.at(-1);
                return tab(passName(r), r.key, byId.get(returning ?? last.name).label.slice(0, 22) + (returning ? " ↩" : ""), !returning);
            }));
            tabs.scrollLeft = chosen ? scroll : tabs.scrollWidth;
            if (focusedTab)
                Array.from(tabs.children).find(button => button.dataset.pass === focusedTab)?.focus({ preventScroll: true });
            const choices = $("visit-choices");
            const siblings = (round?.visits ?? visits).filter(v => v.visitId && v.name === selection.phaseId);
            const focusedVisit = choices.contains(document.activeElement) && document.activeElement.dataset.visit;
            choices.hidden = siblings.length < 2;
            choices.replaceChildren(...(choices.hidden ? [] : siblings.map((v, index) => {
                const button = el("button", "Вызов " + (index + 1));
                button.type = "button";
                button.dataset.visit = v.visitId;
                button.setAttribute("aria-pressed", String(focus === v));
                button.addEventListener("click", () => select({ phaseId: v.name, visitId: v.visitId }));
                return button;
            })));
            if (focusedVisit)
                Array.from(choices.children).find(b => b.dataset.visit === focusedVisit)?.focus({ preventScroll: true });
            next.parentElement.hidden = !round && !focus;
            if (next.parentElement.hidden)
                $("route").replaceChildren();
            if (round || focus) {
                const path = route.map((v, i, items) => {
                    const branch = v.branchId?.replace(/^(if|switch)-\d+-/, "");
                    const parent = byVisit.get(v.parentVisitId);
                    const label = [(parent ? byId.get(parent.name).label + " › " : "") + byId.get(v.name).label, branch && "ветвь " + branch,
                        v.exitReason && reasons[v.exitReason] + " (" + v.exitReason + ")"].filter(Boolean).join(" · ");
                    return (i === 0 ? "" : v.previousVisitId && items[i - 1].visitId === v.previousVisitId ? " → " : " · ") + label;
                });
                $("route").replaceChildren(el("strong", round ? passName(round) + (turn ? " · повтор после «" + byId.get(turn).label + "»" : "") : "Вызов фазы"), el("span", path.join("")));
                next.textContent = repeat ? "К попытке " + repeat.b.index + " →" : "Все фазы";
                next.onclick = () => selectPass(repeat?.b.key ?? "all");
            }
            width = target.clientWidth;
            if (!nodes.length) {
                target.replaceChildren(el("p", "В скрипте пока нет phase(). Добавьте маркеры, чтобы увидеть граф.", "empty"));
                return;
            }
            const focused = target.contains(document.activeElement) ? document.activeElement.getAttribute("data-phase") : null;
            const rank = new Map(nodes.map(n => [n.id, 0])), degree = new Map(rank);
            // Keep the plan's lanes even when a pass shows only part of its path.
            const layout = planned.some(e => e.kind !== "loop") ? planned : edges;
            const forward = layout.filter(e => e.kind !== "loop" && e.from !== e.to);
            for (const e of forward)
                degree.set(e.to, degree.get(e.to) + 1);
            const queue = nodes.filter(n => !degree.get(n.id)).map(n => n.id);
            for (let i = 0; i < queue.length; i++)
                for (const e of forward.filter(e => e.from === queue[i])) {
                    rank.set(e.to, Math.max(rank.get(e.to), rank.get(e.from) + 1));
                    degree.set(e.to, degree.get(e.to) - 1);
                    if (!degree.get(e.to))
                        queue.push(e.to);
                }
            const linked = new Set(forward.flatMap(e => [e.from, e.to]));
            const narrow = width > 0 && width < 600;
            const last = Math.max(...rank.values());
            let tail = linked.size ? last + 1 : 0;
            for (const n of nodes) {
                if (!linked.has(n.id))
                    rank.set(n.id, narrow ? tail++ : last);
            }
            const levels = Math.max(...rank.values()) + 1, rows = new Map(), pos = new Map();
            for (const n of nodes) {
                const level = rank.get(n.id);
                rows.set(level, (rows.get(level) || 0) + 1);
            }
            const lanes = Math.max(...rows.values());
            const vertical = narrow && levels > 1;
            const w = vertical ? Math.max(150, Math.min(200, width - 98)) : Math.max(158, Math.min(210, Math.floor((width || 960) / levels) - 66));
            const gap = Math.floor(((width || 960) - 72 - levels * w) / Math.max(1, levels - 1));
            const h = 74, dx = w + (vertical ? 28 : Math.max(34, Math.min(64, gap))), dy = vertical ? 119 : 108;
            const count = new Map();
            for (const n of nodes) {
                const level = rank.get(n.id), i = count.get(level) || 0;
                count.set(level, i + 1);
                pos.set(n.id, { x: 24 + (vertical ? i : level) * dx, y: 34 + (vertical ? level : i) * dy });
            }
            const feedback = edges.some(e => e.kind === "loop" || rank.get(e.from) >= rank.get(e.to));
            const right = (vertical ? lanes : levels) * dx - dx + w + 24;
            const bottom = (vertical ? levels : lanes) * dy - dy + h + 34;
            const drawing = svg("svg", { width: right + (vertical && feedback ? 70 : 24), height: bottom + (feedback && !vertical ? 78 : 32),
                class: "phase-svg", role: "group", "aria-label": observed ? "Переходы между фазами" : "Граф зависимостей фаз" });
            const defs = svg("defs", {});
            for (const color of ["edge", "success", "accent"]) {
                const marker = svg("marker", { id: "arrow-" + color, viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 5, markerHeight: 5, orient: "auto" });
                marker.append(svg("path", { d: "M0 0L10 5 0 10Z", fill: "var(--" + color + ")" }));
                defs.append(marker);
            }
            drawing.append(defs);
            for (const e of edges) {
                const a = pos.get(e.from), b = pos.get(e.to);
                const loop = e.kind === "loop";
                const traced = observed;
                const color = !traced ? "edge" : loop ? "accent" : "success";
                // Use the same coordinates for horizontal and vertical routing, swapping axes at narrow widths.
                const point = (x, y) => (vertical ? y + " " + x : x + " " + y);
                const x = vertical ? a.y : a.x, y = vertical ? a.x : a.y;
                const u = vertical ? b.y : b.x, v = vertical ? b.x : b.y;
                const length = vertical ? h : w, breadth = vertical ? w : h;
                let d;
                if (loop || u <= x) {
                    const start = x + length * .67, end = u + length * .33;
                    const rail = vertical ? right + 36 : bottom + 47;
                    const sign = start > end ? 1 : -1;
                    d = "M" + point(start, y + breadth) + " L" + point(start, rail - 12) +
                        " C" + point(start, rail) + " " + point(start, rail) + " " + point(start - sign * 12, rail) +
                        " L" + point(end + sign * 12, rail) + " Q" + point(end, rail) + " " + point(end, rail - 12) + " L" + point(end, v + breadth + 3);
                    if (loop && traced && !vertical && start - end > 100) {
                        drawing.append(svg("text", { x: (start + end) / 2, y: rail - 9, class: "loop-label", "text-anchor": "middle" }, "Повтор"));
                    }
                }
                else {
                    const from = y + breadth / 2, to = v + breadth / 2, mid = (x + length + u) / 2;
                    d = "M" + point(x + length, from) + " C" + point(mid, from) + " " + point(mid, to) + " " + point(u - 3, to);
                }
                const path = svg("path", { d, class: "edge " + e.kind + (traced ? " traced" : ""), "marker-end": "url(#arrow-" + color + ")",
                    "data-from": e.from, "data-to": e.to });
                path.append(svg("title", {}, byId.get(e.from).label + " → " + byId.get(e.to).label + " · " + kinds[e.kind]));
                drawing.append(path);
            }
            let restore;
            for (const n of nodes) {
                const p = pos.get(n.id);
                const count = scope ? new Set((options.calls || []).filter(a => a.phaseId === n.id && scope.has(a.visitId)).map(a => a.name)).size : n.agentCount || 0;
                const outside = active && !active.has(n.id);
                const skipped = outside && !options.truncated && !legacy && !round.visits.some(v => v.name === n.id) && (turn || route.some(v => v.exitReason)) &&
                    rounds.some(r => r.loop === round.loop && r.visits.some(v => v.name === n.id));
                const conflict = writeWait(n);
                const state = outside ? "pending" : conflict ? "waiting" : repeat ? "settled" : n.state;
                const tone = n.id === turn ? " returning" : round && n.id === route[0].name ? " entry" : "";
                const status = skipped ? "Пропуск" : outside ? (options.truncated ? "Нет данных" : "Вне попытки") : conflict ? "Путь занят" : n.id === turn ? "Повтор" :
                    active && state === "settled" ? "Пройдено" : states[state] || states.pending;
                const hint = n.hint, batch = count > 1 ? options.agentCount(count) : "";
                const title = [n.label, batch, conflict, hint].filter(Boolean).join("\n");
                const group = svg("g", { transform: "translate(" + p.x + "," + p.y + ")", class: "phase-node " + state + tone + (selection.phaseId === n.id ? " selected" : ""),
                    tabindex: 0, role: "button", "aria-pressed": selection.phaseId === n.id, "aria-label": title + " · " + status, "data-phase": n.id });
                if (n.id === focused)
                    restore = group;
                group.append(svg("title", {}, title));
                for (let layer = Math.min(count, 3) - 1; layer >= 1; layer--) {
                    group.append(svg("rect", { x: layer * 7, y: -layer * 6, width: w - layer * 14, height: h, rx: 10, "aria-hidden": true }));
                }
                const limit = Math.floor((w - (hint ? 52 : 30)) / 8);
                group.append(svg("rect", { width: w, height: h, rx: 10 }), svg("text", { x: 14, y: 29 }, n.label.length > limit ? n.label.slice(0, limit - 1) + "…" : n.label), svg("text", { x: 14, y: 54, class: "node-status" }, status));
                if (hint) {
                    group.append(svg("path", { transform: "translate(" + (w - 33) + ",22)", d: "M0 4h4q4 0 4-4t4-4h5m-3-3 3 3-3 3M4 4q4 0 4 4t4 4h5m-3-3 3 3-3 3",
                        stroke: "var(--muted)", "stroke-width": 1.6, fill: "none", "aria-hidden": true }));
                    group.addEventListener("focus", () => { $("phase-detail").textContent = title; });
                    group.addEventListener("blur", () => options.detail());
                }
                if (batch)
                    group.append(svg("text", { x: w - 13, y: 54, "text-anchor": "end", class: "node-status" }, w < 185 ? "×" + count : batch));
                const choose = () => {
                    const hits = (round?.visits ?? visits).filter(v => v.name === n.id);
                    selection = { phaseId: n.id, visitId: hits.length === 1 ? hits[0].visitId : undefined };
                    chosen = round?.key ?? "all";
                    render();
                    onSelect();
                };
                group.addEventListener("click", choose);
                group.addEventListener("keydown", e => {
                    if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        choose();
                    }
                });
                drawing.append(group);
            }
            const left = target.scrollLeft, top = target.scrollTop;
            target.replaceChildren(drawing);
            target.scrollLeft = left;
            target.scrollTop = top;
            restore?.focus({ preventScroll: true });
        }
        redraw = render;
        render();
    }
    const agentStates = { queued: "В очереди", starting: "Запускается", running: "В работе", waiting_question: "Ждёт ответа",
        retrying: "Назначен повтор", completed: "Готово", errored: "Ошибка", stopped: "Остановлен", unknown: "Не подтверждено" };
    const agentStatus = item => item.replayed ? "Ответ восстановлен" :
        Object.hasOwn(agentStates, item.state) ? agentStates[item.state] : agentStates.unknown;
    const duration = ms => ms < 1000 ? ms + " мс" : (ms / 1000).toLocaleString("ru-RU") + " с";
    function drawTimeline(container, attempts, selection, onSelect) {
        const focused = container.contains(document.activeElement) && document.activeElement.dataset.key;
        const valid = ms => Number.isSafeInteger(ms) && ms >= 0;
        let first = Infinity, last = 0;
        const rows = attempts.map(item => {
            const { queuedMs, startMs, endMs } = item;
            const intervals = [];
            function interval(from, to, kind, label) {
                if (!valid(from) || !valid(to) || to < from)
                    return;
                first = Math.min(first, from);
                last = Math.max(last, to);
                intervals.push({ from, to, kind, label });
            }
            interval(queuedMs, startMs, "queue", "Очередь");
            interval(startMs, endMs, "work", "Работа");
            return { item, intervals };
        });
        const spanMs = last - first;
        if (spanMs >= 0)
            container.dataset.spanMs = String(spanMs);
        else
            delete container.dataset.spanMs;
        const header = el("div", undefined, "gantt-header"), title = el("div", undefined, "gantt-title");
        title.append(el("strong", "Время запросов"));
        header.append(title);
        if (spanMs > 0) {
            title.append(el("span", "Очередь", "queue"), el("span", "Работа", "work"), el("span", "Интервал " + duration(spanMs)));
            const axis = el("div", undefined, "gantt-axis"), ticks = el("span");
            ticks.append(el("span", duration(first)), el("span", duration(Math.round(first + spanMs / 2))), el("span", duration(last)));
            axis.append(el("span", "Агент · запуск CLI"), ticks, el("span", "Состояние и время"));
            header.append(axis);
        }
        const buttons = rows.map(({ item, intervals }) => {
            const { askId, visitId, executionId, attempt, phase, state } = item;
            const button = el("button", undefined, "gantt-row");
            button.type = "button";
            button.dataset.key = JSON.stringify([askId, visitId, executionId, attempt]);
            button.dataset.ask = askId;
            if (!item.replayed)
                button.dataset.attempt = String(attempt || 0);
            button.dataset.state = state;
            button.setAttribute("aria-pressed", String(selection.askId === askId && selection.visitId === visitId &&
                (selection.attempt === undefined || (selection.attempt === attempt && selection.executionId === executionId))));
            button.addEventListener("click", () => onSelect({ phaseId: phase || "", visitId, askId, executionId, attempt: executionId ? attempt : undefined }));
            const name = el("span", item.name + (attempt && !item.replayed ? " · №" + attempt : ""));
            name.append(el("small", item.label));
            const track = svg("svg", { class: "gantt-track", "aria-hidden": true });
            const status = el("span", agentStatus(item), "gantt-status");
            for (const { from, to, kind, label } of intervals) {
                if (to > from)
                    track.append(svg("rect", {
                        class: "gantt-" + kind, x: (from - first) / spanMs * 100 + "%", width: (to - from) / spanMs * 100 + "%",
                        y: kind === "queue" ? "38%" : "30%", height: kind === "queue" ? "24%" : "40%", rx: 2,
                    }));
                status.append(el("small", label + " " + duration(to - from)));
            }
            if (!intervals.length)
                status.append(el("small", item.replayed ? "Без запуска CLI" : "Время неизвестно"));
            button.append(name, track, status);
            return button;
        });
        container.replaceChildren(header, ...buttons);
        if (!buttons.length)
            container.append(el("div", "В снимке нет запросов по выбранному фильтру.", "gantt-empty"));
        if (focused)
            buttons.find(button => button.dataset.key === focused)?.focus({ preventScroll: true });
    }
    const amount = value => Number.isFinite(value) ? value.toLocaleString("ru-RU") : "—";
    function usageValue(usage, field) {
        const observed = usage?.[field] || usage?.byModel?.some(group => Number.isFinite(group[field]));
        return observed ? amount(usage[field]) : "—";
    }
    function drawUsage(usage, estimate, labels, visits) {
        const target = $("usage-breakdown");
        target.hidden = !usage && !Number.isFinite(estimate);
        if (target.hidden)
            return;
        $("usage-total").replaceChildren(el("strong", "Весь запуск"), el("span", "План по тарифу API GPT-5.4  " + (Number.isFinite(estimate) ? "$" + estimate.toFixed(4) : "—")), el("span", "Учтено токенов  " + usageValue(usage, "tokens")), el("span", "Из них в кэше  " + usageValue(usage, "cachedTokens")));
        const groups = $("usage-groups");
        groups.replaceChildren();
        function table(title, rows, label) {
            if (!rows?.length)
                return;
            const table = el("table"), heading = el("tr");
            heading.append(el("th", title), el("th", "Токены"), el("th", "Кэш"));
            table.append(heading);
            for (const row of rows) {
                const tr = el("tr");
                tr.append(el("td", label(row) || "Нет данных"), el("td", amount(row.tokens)), el("td", amount(row.cachedTokens)));
                table.append(tr);
            }
            groups.append(table);
        }
        table("Фаза", usage?.byPhase, row => labels.get(row.phase));
        table("Вызов", usage?.byVisit, row => visits.get(row.visitId));
        table("Модель", usage?.byModel, row => row.model);
        groups.parentElement.hidden = !groups.children.length;
    }
    let progressKey;
    function progress({ nodes = [], visits = [], calls, attempts = [], usageBreakdown, estimatedUSD, truncated, inline }) {
        if (inline) {
            progressKey = undefined;
            $("gantt").hidden = $("usage-breakdown").hidden = true;
            return;
        }
        const labels = new Map(nodes.map(n => [n.id, n.label]));
        const visitNames = new Map();
        for (const [i, v] of visits.entries()) {
            if (!v.visitId)
                continue;
            const index = v.loopPath?.map(p => p.iteration).join(".") || v.iteration;
            visitNames.set(v.visitId, [labels.get(v.name), index && "проход " + index, "вызов " + (i + 1)].filter(Boolean).join(" · "));
        }
        const label = (phase, visitId) => visitNames.get(visitId) || labels.get(phase) || "Фаза не указана";
        const byAsk = new Map(calls.map(c => [c.askId, c])), seen = new Set();
        const rows = attempts.filter(a => matches(a.phase, a.visitId)).map(a => {
            const call = byAsk.get(a.askId);
            if (call && call.visitId === a.visitId)
                seen.add(a.askId);
            return { ...a, name: call?.name || "Запрос", label: label(a.phase, a.visitId) };
        });
        for (const call of calls) {
            if (!seen.has(call.askId) && matches(call.phaseId, call.visitId))
                rows.push({ ...call, phase: call.phaseId, label: label(call.phaseId, call.visitId) });
        }
        const key = JSON.stringify([rows, selection, usageBreakdown, estimatedUSD, truncated, [...labels], [...visitNames]]);
        if (key === progressKey)
            return;
        progressKey = key;
        const container = $("gantt");
        container.hidden = !calls.length && !attempts.length;
        drawTimeline(container, rows, selection, select);
        if (truncated)
            container.append(el("div", "Снимок неполный. Показаны сохранённые попытки.", "gantt-empty"));
        drawUsage(usageBreakdown, estimatedUSD, labels, visitNames);
    }
    return { row, forecast, integration, graph, select, matches, writeWait, progress, usageValue, agentStates, agentStatus, get selection() { return selection; } };
}
