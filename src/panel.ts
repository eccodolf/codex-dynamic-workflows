/** Self-contained viewer assets; no CDN, external fonts, or user-controlled markup. */
export const PANEL_HTML = `<!doctype html>
<html lang="ru" data-zcode-design><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Workflow — наблюдение</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/app.css"><script src="/app.js" defer></script></head>
<body>
<a class="skip" href="#main">К содержимому</a>
<header class="topbar" data-od-id="topbar"><div class="brand"><svg viewBox="0 0 28 28" aria-hidden="true"><path d="M5 4v7m0 0h17m-17 0v13m17-13v13"/><circle cx="5" cy="4" r="3"/><circle cx="5" cy="24" r="3"/><circle cx="22" cy="24" r="3"/></svg><span>Workflow<span class="brand-sub">локальная панель</span></span></div><nav aria-label="Разделы"><a href="#graph-section">Граф</a><a href="#charts-section">Дашборды</a><a href="#activity-section">События</a></nav><span id="connection" class="connection" role="status">Подключение…</span></header>
<main id="main">
<div class="heading"><div><p class="eyebrow">CODEX / DYNAMIC WORKFLOWS</p><h1 id="run-name">Подключение к workflow</h1><p class="run-meta"><code id="run-id">Откройте ссылку из Codex</code><span id="updated"></span></p></div><div class="actions"><button id="pause" type="button" aria-pressed="false">Пауза отображения</button><button id="refresh" type="button">Обновить</button></div></div>
<section id="notice" class="notice" role="alert" hidden><h2>Не удалось получить состояние</h2><p id="notice-text"></p></section>
<section class="metrics" aria-label="Состояние запуска" data-od-id="metrics"><div><span>Состояние</span><strong id="run-status">Ожидание</strong></div><div><span>Активные фазы</span><strong id="active-count">—</strong></div><div><span>Токены / лимит</span><strong id="tokens">—</strong></div><div><span>Токены из кэша</span><strong id="cached">—</strong></div></section>
<section id="graph-section" class="panel" data-od-id="phase-graph"><div class="section-heading"><div><p class="eyebrow">ПОРЯДОК РАБОТЫ</p><h2>Граф зависимостей</h2></div><span id="phase-count" class="subtle"></span></div><p class="explanation">Стрелки показывают зависимости, а не соседство фаз в скрипте. Пунктир — поток данных или повтор.</p><div id="graph" class="graph-wrap" aria-label="Граф фаз"><p class="empty">Загрузка графа…</p></div><div class="legend"><span><i class="swatch pending"></i>Ожидает</span><span><i class="swatch active"></i>В работе</span><span><i class="swatch settled"></i>Без активных операций</span><span><i class="swatch waiting"></i>Нужно продолжение</span></div><div id="phase-detail" class="phase-detail" aria-live="polite">Выберите узел, чтобы увидеть его связи и число операций.</div><details><summary>Связи и ограничения анализа</summary><ul id="edges" class="edge-list"></ul><ul id="graph-warnings" class="warnings"></ul></details></section>
<section id="charts-section" data-od-id="dashboards"><div class="section-heading"><div><p class="eyebrow">ДАННЫЕ ИЗ REPORT</p><h2>Живые дашборды</h2></div><span class="subtle">Обновляются без запросов к модели</span></div><div id="charts" class="chart-grid"><div class="empty">Здесь появятся объявленные в скрипте чарты.</div></div></section>
<section id="activity-section" class="panel" data-od-id="activity"><div class="section-heading"><h2>Последние события</h2><span class="subtle">Журнал запуска</span></div><pre id="activity">Ожидание событий…</pre><div id="run-error" class="notice" hidden></div><ul id="run-warnings" class="warnings"></ul></section>
<footer>Только просмотр. Запуск, остановка и ответы на вопросы остаются в Codex. Явный вход: <code>$workflow</code>.</footer>
</main></body></html>`;

export const PANEL_CSS = `
:root{--bg:#f6f6f1;--surface:#fff;--fg:#111827;--muted:#58616f;--border:#d9ddd9;--accent:#c3420b;--success:#246c41;--success-bg:#eef7ef;--warn:#965600;--warn-bg:#fff6e5;--danger:#a32626;--danger-bg:#fff0ed;--edge:#707a86;--radius:12px;--space:24px;--font:"Segoe UI",Arial,sans-serif;--mono:"Cascadia Code",Consolas,"Courier New",monospace;--font-display:"Segoe UI",Arial,sans-serif;--motion:150ms}
*{box-sizing:border-box}html{scroll-behavior:smooth;scroll-padding-top:94px}body{margin:0;color:var(--fg);background:var(--bg);font:15px/1.55 var(--font)}button,a{-webkit-tap-highlight-color:transparent}button{font:inherit;cursor:pointer;background:var(--surface);color:var(--fg);border:1px solid var(--border);border-radius:7px;min-height:44px;padding:9px 14px;transition:background var(--motion)}button:hover{background:var(--bg)}button:focus-visible,a:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:3px}a{color:inherit}h1,h2,p{margin:0}h1,h2{font-family:var(--font-display)}h1{font-size:30px;font-weight:600;line-height:1.2;letter-spacing:-.02em;overflow-wrap:anywhere}h2{font-size:19px;font-weight:600;line-height:1.3}code,pre{font-family:var(--mono)}[hidden]{display:none!important}
.skip{position:fixed;top:0;left:12px;transform:translateY(-120%);background:var(--surface);padding:12px;z-index:10}.skip:focus{transform:none}.topbar{position:sticky;top:0;z-index:2;display:flex;align-items:center;gap:32px;padding:16px 32px;background:var(--surface);border-bottom:1px solid var(--border)}.brand{display:flex;gap:12px;align-items:center;font-weight:600;line-height:1.1}.brand svg{width:28px;height:28px;fill:var(--surface);stroke:var(--accent);stroke-width:1.8}.brand-sub{display:block;font-size:11px;color:var(--muted);font-weight:400;letter-spacing:.02em;margin-top:5px}nav{display:flex;gap:6px}nav a{padding:10px;text-decoration:none;border-radius:6px;font-size:14px}nav a:hover{background:var(--bg)}.connection{margin-left:auto;color:var(--success);font-size:13px;letter-spacing:.01em}.connection.offline{color:var(--warn)}main{max-width:1320px;margin:auto;padding:36px 32px 24px}.heading{display:flex;justify-content:space-between;align-items:center;gap:24px;margin-bottom:30px}.eyebrow{font-size:10px;letter-spacing:.09em;color:var(--muted);margin-bottom:7px;font-weight:600}.run-meta{display:flex;flex-wrap:wrap;gap:16px;color:var(--muted);font-size:12px;margin-top:12px;overflow-wrap:anywhere}.actions{display:flex;gap:8px;flex-shrink:0}.subtle{font-size:12px;color:var(--muted);letter-spacing:.01em}.metrics{display:grid;grid-template-columns:repeat(4,1fr);margin-bottom:30px;border-top:1px solid var(--border);border-bottom:1px solid var(--border)}.metrics>div{padding:18px 20px 18px 0}.metrics span{display:block;font-size:12px;color:var(--muted);margin-bottom:6px}.metrics strong{font-family:var(--mono);font-size:20px;font-weight:500;overflow-wrap:anywhere}.panel{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:var(--space);margin-bottom:30px}.section-heading{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:18px}.explanation{font-size:13px;color:var(--muted);margin:-7px 0 18px;max-width:80ch}.graph-wrap{overflow:auto;border:1px solid var(--border);border-radius:8px;background-color:var(--bg);background-image:radial-gradient(var(--border) .7px,transparent .7px);background-size:16px 16px;min-height:210px}.phase-svg{display:block;max-width:none;margin-inline:auto}.phase-svg .edge{stroke:var(--edge);stroke-width:1.6;fill:none}.phase-svg .edge.loop,.phase-svg .edge.stream{stroke-dasharray:5 4}.phase-node{cursor:pointer}.phase-node rect{fill:var(--surface);stroke:var(--edge);stroke-width:1.1}.phase-node.active rect{stroke:var(--accent);stroke-width:2}.phase-node.settled rect{fill:var(--success-bg);stroke:var(--success)}.phase-node.waiting rect,.phase-node.stopped rect{fill:var(--warn-bg);stroke:var(--warn)}.phase-node:focus rect,.phase-node.selected rect{stroke:var(--accent);stroke-width:2.5}.phase-node text{fill:var(--fg);font-family:var(--font);font-size:13px}.phase-node .node-status{fill:var(--muted);font-family:var(--mono);font-size:10px}.legend{display:flex;flex-wrap:wrap;gap:10px 22px;font-size:11px;color:var(--muted);margin-top:14px}.legend span{display:flex;align-items:center;gap:6px}.swatch{width:9px;height:9px;border:1px solid var(--edge);border-radius:2px;background:var(--surface)}.swatch.active{border:2px solid var(--accent)}.swatch.settled{background:var(--success-bg);border-color:var(--success)}.swatch.waiting{background:var(--warn-bg);border-color:var(--warn)}.phase-detail{font-size:13px;color:var(--muted);padding:14px 0;min-height:50px;overflow-wrap:anywhere}summary{cursor:pointer;padding:10px 0;font-size:13px;min-height:44px}.edge-list,.warnings{font-size:12px;padding-left:20px;overflow-wrap:anywhere}.warnings{color:var(--warn);margin:12px 0 0}.edge-list li,.warnings li{padding:3px 0}.chart-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px;margin-bottom:30px}.chart-card{padding:22px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);min-width:0}.chart-card h3{margin:0;font-size:16px;font-weight:600;overflow-wrap:anywhere}.chart-top{display:flex;justify-content:space-between;gap:12px;align-items:start;margin-bottom:12px}.chart-top .latest{font:24px var(--mono)}.chart-caption{font-size:11px;color:var(--muted);margin-top:8px;overflow-wrap:anywhere}.chart-svg{width:100%;display:block}.chart-svg text{fill:var(--muted);font:11px var(--font)}.chart-svg .grid{stroke:var(--border);stroke-width:1}.chart-svg .series{stroke:var(--success);stroke-width:2.3;fill:none}.chart-svg .bar{fill:var(--success)}.chart-svg .dot{fill:var(--success)}.empty{padding:40px 24px;color:var(--muted);font-size:14px;text-align:center;max-width:70ch;margin:auto}.chart-grid>.empty{grid-column:1/-1;border:1px dashed var(--border);border-radius:var(--radius);width:100%}table{width:100%;border-collapse:collapse;font-size:12px;table-layout:fixed}th,td{text-align:left;padding:8px;border-bottom:1px solid var(--border);overflow-wrap:anywhere}th{font-weight:600}pre{margin:0;font-size:12px;line-height:1.8;white-space:pre-wrap;word-break:break-word;max-height:340px;overflow:auto}.notice{background:var(--danger-bg);color:var(--danger);border:1px solid var(--danger);border-radius:8px;padding:16px;margin:0 0 24px;overflow-wrap:anywhere}.notice h2{font-size:16px;margin-bottom:6px}.notice p{font-size:13px}footer{font-size:12px;color:var(--muted);padding:0 0 12px;max-width:90ch}
@media(max-width:900px){.topbar{padding:14px 20px;gap:16px}main{padding:28px 20px}.heading{align-items:start;flex-direction:column;gap:18px}.chart-grid{grid-template-columns:1fr}.metrics strong{font-size:18px}}
@media(max-width:540px){.topbar{flex-wrap:wrap;padding:12px 16px;gap:12px}.topbar nav{order:3;width:100%;justify-content:space-between}.connection{font-size:11px}.brand-sub{font-size:10px}main{padding:24px 16px}.heading{margin-bottom:22px}h1{font-size:25px}.metrics{grid-template-columns:repeat(2,minmax(0,1fr));gap:0 12px}.metrics>div{padding:14px 0}.panel{padding:16px;margin-bottom:24px}.section-heading{align-items:start;flex-direction:column;gap:8px}.actions{width:100%}.actions button{flex:1;padding:9px 8px;font-size:13px}.chart-card{padding:16px}.legend{gap:8px 12px}.run-meta{gap:7px}html{scroll-padding-top:130px}}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}*{transition:none!important}}
`;

export const PANEL_SCRIPT = String.raw`
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const number = (n) => new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(n || 0);
  const states = { pending:'ожидает', active:'в работе', settled:'нет активных операций', waiting:'нужно продолжение', stopped:'остановлена' };
  const statuses = { awaiting_confirmation:'Нужно подтверждение', running:'Выполняется', waiting_holes:'Ожидает продолжения', completed:'Завершён', errored:'Ошибка', stopped:'Остановлен', superseded:'Заменён' };
  const kinds = { data:'данные', control:'ожидание', stream:'поток', loop:'повтор' };
  const el = (tag, text, className) => { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; if (className) n.className = className; return n; };
  const svg = (tag, attrs, text) => { const n = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k,v] of Object.entries(attrs || {})) n.setAttribute(k,String(v)); if (text !== undefined) n.textContent = text; return n; };
  const text = (id, value) => { const n = $(id); if (n.textContent !== String(value)) n.textContent = value; };
  let last, paused = false, selected = '', stream;
  const params = new URLSearchParams(location.hash.slice(1));
  const run = params.get('run'), token = params.get('token');
  const endpoint = (route) => route + '?' + new URLSearchParams({ run, token });
  function notice(message) { $('notice').hidden = !message; text('notice-text', message || ''); }
  function connection(message, offline) { text('connection', message); $('connection').classList.toggle('offline', !!offline); }
  function list(id, values) { $(id).replaceChildren(...values.map((v) => el('li',v))); }
  function detail(graph) {
    const n = graph.nodes.find((v) => v.id === selected);
    if (!n) { text('phase-detail','Выберите узел, чтобы увидеть его связи и число операций.'); return; }
    const inputs = [...new Set(graph.edges.filter((e) => e.to === n.id).map((e) => e.from))];
    text('phase-detail', n.label + ' — ' + (states[n.state] || n.state) + '; ask: ' + number(n.asks) + '; команды: ' + number(n.worldRuns) + (inputs.length ? '; зависит от: ' + inputs.join(', ') : '; входящих зависимостей нет'));
  }
  function drawGraph(graph) {
    const target = $('graph'), nodes = graph.nodes || [], edges = graph.edges || [];
    text('phase-count',number(nodes.length) + ' фаз · ' + number(edges.length) + ' связей');
    if (!nodes.length) { target.replaceChildren(el('p','В скрипте пока нет phase(). Добавьте маркеры, чтобы увидеть граф.','empty')); list('edges',[]); list('graph-warnings',[]); return; }
    const ids = new Set(nodes.map((n) => n.id)), rank = new Map(nodes.map((n) => [n.id,0])), degree = new Map(nodes.map((n) => [n.id,0]));
    const forward = edges.filter((e) => e.kind !== 'loop' && e.from !== e.to && ids.has(e.from) && ids.has(e.to));
    for (const e of forward) degree.set(e.to, degree.get(e.to) + 1);
    const queue = nodes.filter((n) => degree.get(n.id) === 0).map((n) => n.id);
    for (let i=0; i<queue.length; i++) for (const e of forward.filter((e) => e.from === queue[i])) {
      rank.set(e.to,Math.max(rank.get(e.to), rank.get(e.from) + 1));
      degree.set(e.to,degree.get(e.to)-1); if (!degree.get(e.to)) queue.push(e.to);
    }
    const rows = new Map(), positions = new Map();
    for (const n of nodes) { const level = rank.get(n.id); const row = rows.get(level) || 0; positions.set(n.id,{x:30+level*290,y:36+row*112}); rows.set(level,row+1); }
    const width = Math.max(570,(Math.max(...rank.values())+1)*290+30), height = Math.max(210,Math.max(...rows.values())*112+60);
    const drawing = svg('svg',{viewBox:'0 0 '+width+' '+height,width,height,class:'phase-svg',role:'group','aria-label':'Граф зависимостей фаз. Текстовые связи перечислены ниже.'});
    const defs = svg('defs'); const marker = svg('marker',{id:'arrow',viewBox:'0 0 10 10',refX:9,refY:5,markerWidth:7,markerHeight:7,orient:'auto-start-reverse'}); marker.append(svg('path',{d:'M 0 0 L 10 5 L 0 10 z',fill:'var(--edge)'})); defs.append(marker); drawing.append(defs);
    for (const e of edges) {
      const a=positions.get(e.from),b=positions.get(e.to); if(!a||!b)continue;
      const x=a.x+220,y=a.y+35, bx=b.x,by=b.y+35;
      const d=bx>x ? 'M '+x+' '+y+' C '+(x+35)+' '+y+', '+(bx-35)+' '+by+', '+bx+' '+by : 'M '+x+' '+y+' C '+(x+36)+' '+(y+65)+', '+(bx-24)+' '+(by+65)+', '+bx+' '+by;
      const path=svg('path',{d,class:'edge '+e.kind,'marker-end':'url(#arrow)','data-from':e.from,'data-to':e.to}); path.append(svg('title',{},e.from+' → '+e.to+' ('+(kinds[e.kind]||e.kind)+')')); drawing.append(path);
    }
    for (const n of nodes) {
      const p=positions.get(n.id); const state=states[n.state]?n.state:'pending';
      const group=svg('g',{transform:'translate('+p.x+','+p.y+')',class:'phase-node '+state+(selected===n.id?' selected':''),tabindex:0,role:'button','aria-label':n.label+': '+(states[state]||state),'data-phase':n.id});
      group.append(svg('title',{},n.label),svg('rect',{width:220,height:72,rx:8}),svg('text',{x:14,y:27},n.label.length>28?n.label.slice(0,27)+'…':n.label),svg('text',{x:14,y:50,class:'node-status'},states[state]));
      const select=()=>{selected=n.id; for(const g of drawing.querySelectorAll('[data-phase]'))g.classList.toggle('selected',g.dataset.phase===selected); detail(graph);};
      group.addEventListener('click',select);group.addEventListener('keydown',(e)=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();select();}});drawing.append(group);
    }
    const scroll=target.scrollLeft;target.replaceChildren(drawing);target.scrollLeft=scroll;
    list('edges',edges.map((e)=>e.from+' → '+e.to+' · '+(kinds[e.kind]||e.kind)));
    list('graph-warnings',(graph.warnings||[]).map((w)=>'Строка '+w.line+': '+w.message)); detail(graph);
  }
  function drawChart(chart) {
    const card=el('article',undefined,'chart-card');card.dataset.chart=chart.id;
    const top=el('div',undefined,'chart-top'),heading=el('div');heading.append(el('h3',chart.title),el('p',chart.mode==='stream'?'Поток report → '+chart.id:'Статические данные','subtle'));top.append(heading);
    const points=chart.points||[]; if(points.length)top.append(el('span',number(points[points.length-1].value),'latest'));card.append(top);
    if(!points.length){card.append(el('p','Ожидание точек. Публикуйте report(item, '+JSON.stringify(chart.id)+') с полями осей.','empty'));return card;}
    const plot=svg('svg',{viewBox:'0 0 680 230',class:'chart-svg',role:'img','aria-label':chart.title+': '+points.length+' точек; последняя '+points[points.length-1].label+' = '+points[points.length-1].value});
    const low=Math.min(0,...points.map((p)=>p.value)),high=Math.max(0,...points.map((p)=>p.value)),span=(high-low)||1;
    const x=(i)=>58+(points.length===1?280:i/(points.length-1)*590), y=(v)=>185-(v-low)/span*160;
    for(let i=0;i<3;i++){const v=low+span*i/2,py=y(v);plot.append(svg('line',{x1:55,x2:652,y1:py,y2:py,class:'grid'}),svg('text',{x:48,y:py+4,'text-anchor':'end'},number(v)));}
    if(chart.type==='bar') {
      const shown=points.slice(-200),step=590/shown.length;
      for(let i=0;i<shown.length;i++){const p=shown[i],r=svg('rect',{x:58+i*step,y:Math.min(y(p.value),y(0)),width:Math.max(1,step-4),height:Math.max(1,Math.abs(y(p.value)-y(0))),class:'bar'});r.append(svg('title',{},p.label+': '+p.value));plot.append(r);}
    } else {
      plot.append(svg('polyline',{points:points.map((p,i)=>x(i)+','+y(p.value)).join(' '),class:'series'}));
      plot.append(svg('circle',{cx:x(points.length-1),cy:y(points[points.length-1].value),r:4,class:'dot'}));
    }
    plot.append(svg('text',{x:58,y:209},String(points[0].label).slice(0,32)),svg('text',{x:652,y:209,'text-anchor':'end'},String(points[points.length-1].label).slice(0,32)));
    card.append(plot,el('p',chart.xLabel+' / '+chart.yLabel+' · '+number(points.length)+' точек'+(chart.type==='bar'&&points.length>200?' · последние 200 на графике':''),'chart-caption'));
    const details=el('details');details.append(el('summary','Посмотреть значения'));
    const table=el('table');const head=el('thead'),tr=el('tr');tr.append(el('th',chart.xLabel),el('th',chart.yLabel));head.append(tr);const body=el('tbody');
    for(const p of points.slice(-100)){const row=el('tr');row.append(el('td',p.label),el('td',number(p.value)));body.append(row);}table.append(head,body);details.append(table);card.append(details);
    if(chart.invalidItems)card.append(el('p','Пропущено некорректных записей: '+number(chart.invalidItems),'warnings'));
    return card;
  }
  function render(s) {
    last=s; if(paused)return;
    text('run-name',s.name);text('run-id',s.id);text('run-status',statuses[s.status]||s.status);
    text('updated','Обновлено '+new Date().toLocaleTimeString('ru-RU'));document.title=s.name+' — Workflow';
    const graph=s.phaseGraph||{nodes:[],edges:[],warnings:[]};text('active-count',number(graph.nodes.filter((n)=>n.state==='active').length)+' / '+number(graph.nodes.length));
    text('tokens',number(s.tokens)+(s.budget?' / '+number(s.budget.cap):''));text('cached',number(s.cachedTokens));drawGraph(graph);
    $('charts').replaceChildren(...((s.dashboards||[]).length?s.dashboards.map(drawChart):[el('p','Дашбордов пока нет. Объявите artifact.chart с осями x/y и направьте в него report(item, tag).','empty')]));
    text('activity',(s.log||[]).join('\n')||'В журнале ещё нет сообщений log().');
    $('run-error').hidden=!s.error;text('run-error',s.error?(s.error.message||JSON.stringify(s.error)):'');list('run-warnings',s.warnings||[]);
  }
  async function refresh() {
    try {
      const response=await fetch(endpoint('/api/snapshot'),{signal:AbortSignal.timeout(10000)});const payload=await response.json();
      if(!response.ok)throw new Error(payload.error||'HTTP '+response.status);notice('');render(payload);return true;
    } catch(error){notice(error.message+' Проверьте, что Codex открыт, затем нажмите «Обновить».');return false;}
  }
  async function connect() {
    if(!run||!token){notice('Откройте приватную ссылку, которую возвращает workflow_view в Codex.');connection('Нет ссылки',true);return;}
    stream?.close();connection('Подключение…',true);
    if(!await refresh()){connection('Нет соединения',true);return;}
    stream=new EventSource(endpoint('/events'));
    stream.addEventListener('snapshot',(event)=>{try{notice('');render(JSON.parse(event.data));connection(paused?'Отображение на паузе':'Подключено · SSE',paused);}catch{notice('Не удалось прочитать обновление. Нажмите «Обновить».');}});
    stream.onerror=()=>connection('Переподключение…',true);
  }
  // Keep the private run/token fragment intact when navigating between sections.
  for (const link of document.querySelectorAll('a[href^="#"]')) link.addEventListener('click',(event)=>{
    event.preventDefault();const target=$(link.getAttribute('href').slice(1));
    target?.scrollIntoView();if(target?.id==='main'){target.setAttribute('tabindex','-1');target.focus({preventScroll:true});}
  });
  $('pause').addEventListener('click',()=>{paused=!paused;$('pause').setAttribute('aria-pressed',String(paused));text('pause',paused?'Продолжить отображение':'Пауза отображения');if(!paused&&last)render(last);connection(paused?'Отображение на паузе':'Подключено · SSE',paused);});
  $('refresh').addEventListener('click',connect);window.addEventListener('pagehide',()=>stream?.close());connect();
})();
`;

export const PANEL_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#f6f6f1"/><path d="M9 6v8h14v12M9 14v12" fill="none" stroke="#c3420b" stroke-width="2"/><g fill="#f6f6f1" stroke="#c3420b" stroke-width="2"><circle cx="9" cy="6" r="3"/><circle cx="9" cy="26" r="3"/><circle cx="23" cy="26" r="3"/></g></svg>`;
