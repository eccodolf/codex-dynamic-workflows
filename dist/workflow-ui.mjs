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
<p class="table-note">План в USD рассчитан по тарифу API GPT-5.4. Списание в Codex может отличаться.</p>`;
export const GRAPH = `<div class="graph-board">
<div id="passes" role="group" aria-label="Проходы цикла" hidden></div>
<div id="graph" class="graph-wrap" aria-label="Граф фаз"></div>
<div class="pass-footer" hidden><div id="route" aria-live="polite"></div><button id="next-pass" type="button"></button></div>
</div>`;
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
.graph-board{margin-block:12px;border:1px solid var(--border);border-radius:12px;background:var(--surface);overflow:hidden}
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
#passes span.last{color:var(--success)}
#passes [aria-pressed=true],#passes button:hover{border-color:var(--accent);background:var(--tint)}
#passes [aria-pressed=true]{box-shadow:inset 0 0 0 1px var(--accent)}
.pass-footer{justify-content:space-between;flex-wrap:wrap;border-top:1px solid var(--border);font-size:13px}
#route{flex:1 1 190px;overflow-wrap:anywhere}
#route strong{display:block;margin-bottom:3px}
#route span{color:var(--muted)}
.pass-footer button{color:var(--surface);background:var(--fg);border:none;padding-inline:16px}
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
    const kinds = { data: "данные", control: "ожидание", stream: "поток", loop: "повтор", visit: "порядок вызовов" };
    let runId, chosen, redraw, width;
    if (window.ResizeObserver)
        new window.ResizeObserver(() => {
            if (redraw && width !== target.clientWidth)
                redraw();
        }).observe(target);
    function graph(data, options) {
        const { nodes, visits = [] } = data;
        if (runId !== options.runId) {
            runId = options.runId;
            chosen = undefined;
        }
        const byId = new Map(nodes.map(n => [n.id, n]));
        const passes = new Map(), loops = new Set();
        for (const v of visits) {
            if (v.historical || !Number.isInteger(v.iteration) || !byId.has(v.name))
                continue;
            const key = v.loop + "-" + v.iteration;
            if (!passes.has(key))
                passes.set(key, { key, loop: v.loop, index: v.iteration, phases: [] });
            passes.get(key).phases.push(v.name);
            loops.add(v.loop);
        }
        const rounds = [...passes.values()];
        const latest = rounds.at(-1);
        rounds.sort((a, b) => a.loop - b.loop || a.index - b.index);
        const edges = data.edges.filter(e => byId.has(e.from) && byId.has(e.to));
        // Phase markers can run without any awaited operation. Distinguish their order from dependencies.
        const addEdge = (from, to, kind) => {
            if (!edges.some(e => e.from === from && e.to === to && (e.kind === "loop") === (kind === "loop")))
                edges.push({ from, to, kind });
        };
        const connected = new Set(edges.filter(e => e.kind !== "loop").flatMap(e => [e.from, e.to]));
        const previous = new Map();
        for (const round of rounds) {
            const prev = previous.get(round.loop);
            if (prev) {
                prev.next = round;
                addEdge(prev.phases.at(-1), round.phases[0], "loop");
            }
            round.phases.forEach((phase, i) => {
                const from = round.phases[i - 1];
                if (i && phase !== from && (!connected.has(phase) || !connected.has(from)))
                    addEdge(from, phase, "visit");
            });
            previous.set(round.loop, round);
        }
        const loopNumbers = new Map([...loops].map((id, i) => [id, i + 1]));
        const passName = (round) => (loops.size > 1 ? "Цикл " + loopNumbers.get(round.loop) + " · " : "") + "Попытка " + round.index;
        function selectPass(key) {
            chosen = key;
            render();
            const button = tabs.querySelector('[aria-pressed="true"]');
            button?.focus({ preventScroll: true });
            button?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        }
        function render() {
            const round = chosen === "all" ? undefined : passes.get(chosen) ?? latest;
            const active = round && new Set(round.phases);
            const turn = round?.next && round.phases.at(-1);
            const tab = (label, key, end, last) => {
                const button = el("button", label);
                button.type = "button";
                button.setAttribute("aria-pressed", String(key === (round?.key ?? "all")));
                button.addEventListener("click", () => selectPass(key));
                if (end)
                    button.append(el("span", end, last ? "last" : ""));
                return button;
            };
            tabs.hidden = !rounds.length;
            const scroll = tabs.scrollLeft;
            const focusedTab = tabs.contains(document.activeElement);
            tabs.replaceChildren(tab("Все фазы", "all"), ...rounds.map(r => tab(passName(r), r.key, byId.get(r.phases.at(-1)).label.slice(0, 22) + (r.next ? " ↩" : ""), !r.next)));
            tabs.scrollLeft = chosen ? scroll : tabs.scrollWidth;
            if (focusedTab)
                tabs.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
            next.parentElement.hidden = !round;
            if (round) {
                $("route").replaceChildren(el("strong", passName(round) + (round.next ? " · повтор после «" + byId.get(turn).label + "»" : "")), el("span", round.phases.map(id => byId.get(id).label).join(" → ")));
                next.textContent = round.next ? "К попытке " + round.next.index + " →" : "Все фазы";
                next.onclick = () => selectPass(round.next?.key ?? "all");
            }
            width = target.clientWidth;
            if (!nodes.length) {
                target.replaceChildren(el("p", "В скрипте пока нет phase(). Добавьте маркеры, чтобы увидеть граф.", "empty"));
                return;
            }
            const focused = target.contains(document.activeElement) ? document.activeElement.getAttribute("data-phase") : null;
            const rank = new Map(nodes.map(n => [n.id, 0])), degree = new Map(rank);
            const forward = edges.filter(e => e.kind !== "loop" && e.from !== e.to);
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
            const h = 74, dx = w + (vertical ? 28 : 64), dy = vertical ? 119 : 108;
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
                class: "phase-svg", role: "group", "aria-label": "Граф зависимостей фаз" });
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
                const traced = round ? (loop ? round.next?.phases[0] === e.to && round.phases.at(-1) === e.from :
                    round.phases.some((id, i) => id === e.to && round.phases[i - 1] === e.from)) :
                    (byId.get(e.from).state !== "pending" && byId.get(e.to).state !== "pending");
                if (loop && turn && !traced)
                    continue;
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
                const p = pos.get(n.id), count = n.agentCount || 0;
                const skipped = active && !active.has(n.id);
                const state = skipped ? "pending" : round?.next ? "settled" : n.state;
                const tone = n.id === turn ? " returning" : round && n.id === round.phases[0] ? " entry" : "";
                const status = skipped ? "Вне попытки" : n.id === turn ? "Повтор" :
                    active && state === "settled" ? "Пройдено" : states[state] || states.pending;
                const hint = n.hint, batch = count > 1 ? options.agentCount(count) : "";
                const title = [n.label, batch, hint].filter(Boolean).join("\n");
                const group = svg("g", { transform: "translate(" + p.x + "," + p.y + ")", class: "phase-node " + state + tone + (options.selected === n.id ? " selected" : ""),
                    tabindex: 0, role: "button", "aria-label": title + " · " + status, "data-phase": n.id });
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
                const select = () => {
                    options.selected = n.id;
                    for (const g of drawing.querySelectorAll("[data-phase]"))
                        g.classList.toggle("selected", g.dataset.phase === n.id);
                    options.select(n);
                };
                group.addEventListener("click", select);
                group.addEventListener("keydown", e => {
                    if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        select();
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
    return { row, graph };
}
