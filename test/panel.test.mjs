import { test } from "node:test";
import assert from "node:assert/strict";
import * as vm from "node:vm";
import { parseHTML } from "linkedom";
import { PANEL_HTML, PANEL_SCRIPT } from "../dist/panel.js";
import { startPanel } from "../dist/panel-client.mjs";
import { waitFor } from "./helpers.mjs";

const A="ask-"+"a".repeat(24),B="ask-"+"b".repeat(24),C="ask-"+"c".repeat(24);
const NOW=Date.parse("2026-12-04T00:00:10.000Z");
function snapshot(){return {
  id:"wf-panel-00000000",name:"Panel test",status:"running",workspace:"C:\\actual-project",readOnly:false,
  createdAt:"2026-12-04T00:00:00.000Z",codexRuntime:{version:"0.173.0",source:"npm",launcher:"C:\\npm\\codex.js"},
  phaseGraph:{nodes:[{id:"Work",label:"Work",state:"active",asks:1,worldRuns:0},{id:"Next",label:"Next",state:"pending",asks:1,worldRuns:0}],edges:[{from:"Work",to:"Next",kind:"data"}],warnings:[]},
  monitor:{owned:true,outputCursor:4,retainedFrom:1,truncated:false,limits:{agents:500,events:2000,bytes:2097152,eventChars:16384},agents:[
    {id:A,agent:"reader",seq:1,phase:"Work",state:"running",attempt:1,pid:123,cliVersion:"0.173.0",lastEventAt:"2026-12-04T00:00:07.000Z",startedAt:"2026-12-04T00:00:01.000Z",history:"live"},
    {id:B,agent:"checker",seq:1,phase:"Work",state:"completed",attempt:1,tokens:7,cachedTokens:2,endedAt:"2026-12-04T00:00:05.000Z",history:"live"},
    {id:C,agent:"writer",seq:1,phase:"Next",state:"queued",attempt:0,queuedAt:"2026-12-04T00:00:02.000Z",history:"live"},
  ]},
  tokens:7,cachedTokens:2,dashboards:[],log:["workflow log"],warnings:[],reports:[],artifacts:[],holes:[],questions:[],
};}
function records(){return [
  {id:1,askId:A,agent:"reader",seq:1,attempt:1,time:"2026-12-04T00:00:07.000Z",kind:"message",text:'Public progress <img src=x onerror="window.__unsafe=true">'},
  {id:2,askId:A,agent:"reader",seq:1,attempt:1,kind:"stdout",text:"tests: ok"},
  {id:3,askId:A,agent:"reader",seq:1,attempt:1,kind:"stderr",text:"public diagnostic"},
  {id:4,askId:B,agent:"checker",seq:1,attempt:1,kind:"result",text:"checker final answer"},
];}
function mount(t,options={}){
  const {window}=parseHTML(PANEL_HTML),document=window.document,requests=[],streams=[],intervals=new Map(),copied=[];
  let state=options.snapshot??snapshot(),output=options.output??records(),clock=NOW,timerId=0;
  class Clock extends Date{constructor(...args){super(...(args.length?args:[clock]));}static now(){return clock;}}
  class Stream{
    constructor(url){this.url=url;this.listeners=new Map();streams.push(this);}
    addEventListener(type,handler){this.listeners.set(type,handler);}
    close(){this.closed=true;}
    emit(value){this.listeners.get("snapshot")?.({data:JSON.stringify(value)});}
  }
  const fetch=async(route)=>{
    const url=new URL(route,"http://127.0.0.1:49000");requests.push(url);
    if(url.pathname==="/api/snapshot"){
      const response=await options.respondSnapshot?.(url);
      return response??(options.snapshotError?{ok:false,status:503,json:async()=>({error:options.snapshotError})}:{ok:true,json:async()=>structuredClone(state)});
    }
    if(url.pathname==="/api/saved")return {ok:true,json:async()=>structuredClone(options.saved?.(url))};
    if(url.pathname==="/api/history")return {ok:true,json:async()=>structuredClone(options.history?.(url)??{runs:[],nextCursor:null})};
    assert.equal(url.pathname,"/api/output","the panel must not create execution or file-serving requests");
    if(options.respond){const response=await options.respond(url);if(response)return response;}
    const after=Number(url.searchParams.get("after")??0),ask=url.searchParams.get("ask"),limit=Number(url.searchParams.get("limit")??200);
    const matches=output.filter(event=>event.id>after&&(!ask||event.askId===ask)),events=matches.slice(0,limit),hasMore=matches.length>events.length;
    return {ok:true,json:async()=>({events:structuredClone(events),nextCursor:hasMore?events.at(-1).id:Math.max(0,...output.map(event=>event.id)),lastCursor:Math.max(0,...output.map(event=>event.id)),hasMore,truncated:options.truncated??false,retainedFrom:options.truncated?3:1})};
  };
  window.HTMLElement.prototype.scrollIntoView ??= function(){};
  const location={hash:options.locationHash??"#run=wf-panel-00000000&token="+"0".repeat(64)};
  const environment={window,document,location,navigator:{clipboard:{writeText:async(value)=>{if(options.copyError)throw new Error("Clipboard denied");copied.push(value);}}},fetch,EventSource:Stream,URLSearchParams,URL,Blob,Intl,Date:Clock,AbortSignal,TextEncoder,console,setTimeout,clearTimeout,setInterval:(fn)=>{const id=++timerId;intervals.set(id,fn);return id;},clearInterval:(id)=>intervals.delete(id)};
  if(options.asset)vm.runInNewContext(PANEL_SCRIPT,environment);else startPanel(environment);
  t.after(()=>{window.dispatchEvent(new window.Event("pagehide"));intervals.clear();});
  return {
    document,window,requests,streams,copied,location,
    get state(){return state;},get output(){return output;},
    emit(value){state=structuredClone(value);streams.at(-1).emit(state);},
    tick(ms){clock+=ms;for(const fn of intervals.values())fn();},
    click(selector){const target=document.querySelector(selector);assert.ok(target,selector);target.dispatchEvent(new window.Event("click",{bubbles:true,cancelable:true}));},
    input(selector,value,type="input"){const target=document.querySelector(selector);assert.ok(target,selector);if(target.localName==="select")for(const option of target.querySelectorAll("option"))option.toggleAttribute("selected",option.value===value);else target.value=value;target.dispatchEvent(new window.Event(type,{bubbles:true}));},
    async ready(){assert.ok(document.getElementById("agents"),"automatic agent monitor is missing");await waitFor(()=>document.querySelectorAll("#agents button[data-ask]").length===3);await waitFor(()=>streams.length>0);await new Promise(resolve=>setImmediate(resolve));},
    async flush(){await new Promise(resolve=>setImmediate(resolve));},
  };
}

test("the web forecast compares recorded time and tokens with history or the static plan", async t => {
  const app = mount(t, { asset:true });
  await app.ready();
  const section = app.document.getElementById("forecast");
  assert.equal(section.hidden, true);
  const forecast = { minutes:2, tokens:220 };
  app.emit({ ...snapshot(), forecast });
  assert.equal(section.hidden, false);
  assert.match(section.textContent, /2 мин.*220/);
  assert.doesNotMatch(section.textContent, /p90/);
  forecast.historical = { count:10, p50Ms:5000, p90Ms:9000, p50Tokens:500, p90Tokens:900 };
  app.emit({ ...snapshot(), status:"completed", durationMs:6000, progress:{ total:1, usage:0 }, forecast });
  assert.match(section.textContent, /10.*5 с.*500.*p90.*9 с.*900.*Факт.*6 с.*0/);
});

test("parallel attempts share a clock, keep queue time separate and select one retry's output", async t => {
  const state = snapshot();
  state.monitor.attempts = [
    { askId:A, executionId:"run", phase:"Work", attempt:1, state:"retrying", startMs:0, endMs:2000 },
    { askId:B, executionId:"run", phase:"Work", attempt:1, state:"completed", startMs:0, endMs:2000 },
  ];
  const output = [1, 2].map(attempt => ({ ...records()[0], id:attempt, attempt, text:"message " + attempt }));
  const app = mount(t, { snapshot:state, output, asset:true });
  await app.ready();
  const doc = app.document, chart = doc.getElementById("gantt");
  assert.ok(chart, "attempt timeline");
  const spanMs = Number(chart.dataset.spanMs);
  assert.equal(spanMs, 2000);
  assert.deepEqual(Array.from(chart.querySelectorAll(".gantt-work"), bar => bar.getAttribute("width")), ["100%", "100%"]);
  const row = (id, attempt) => chart.querySelector('[data-ask="' + id + '"][data-attempt="' + attempt + '"]');
  assert.equal(row(C, 0).querySelector("rect"), null);
  assert.match(row(C, 0).textContent, /В очереди/);
  state.monitor.attempts[1].queuedMs = 0;
  state.monitor.attempts[1].startMs = 500;
  state.monitor.attempts.push({ askId:A, executionId:"run", phase:"Work", attempt:2, state:"running", startMs:2200 });
  state.monitor.agents[0].attempt = 2;
  app.emit(state);
  assert.equal(row(B, 1).querySelector(".gantt-queue").getAttribute("width"), "25%");
  assert.equal(row(B, 1).querySelector(".gantt-work").getAttribute("x"), "25%");
  assert.equal(row(B, 1).querySelector(".gantt-work").getAttribute("width"), "75%");
  assert.equal(row(A, 2).querySelector("rect"), null, "an unfinished attempt has no invented end");
  assert.match(row(A, 2).textContent, /В работе|Выполняется/);
  row(A, 1).click();
  await app.flush();
  assert.ok(doc.querySelector('[data-phase="Work"].selected'));
  assert.equal(row(A, 1).getAttribute("aria-pressed"), "true");
  assert.equal(row(A, 2).getAttribute("aria-pressed"), "false");
  assert.match(doc.getElementById("agent-detail").textContent, /попытка 1/);
  assert.doesNotMatch(doc.getElementById("agent-detail").textContent, /PID 123/);
  assert.match(doc.getElementById("output").textContent, /message 1/);
  assert.doesNotMatch(doc.getElementById("output").textContent, /message 2/);
  app.click("#theme-toggle");
  state.monitor.attempts[2].endMs = 3000;
  app.emit(state);
  assert.equal(row(A, 1).getAttribute("aria-pressed"), "true");
  assert.equal(chart.dataset.spanMs, "3000");
});

test("a replayed answer has no new CLI attempt and completed retries remain recorded offline", async t => {
  const state = snapshot();
  state.status = "completed";
  state.monitor.owned = false;
  state.phaseInstances = [
    { name:"Work", visitId:"before", historical:true, loop:1, iteration:1 },
    { name:"Work", visitId:"now", loop:1, iteration:1 },
  ];
  Object.assign(state.monitor.agents[0], { visitId:"now", state:"completed", attempt:2, history:"replayed" });
  state.monitor.attempts = [1,2].map(attempt => ({
    askId:A, executionId:"before", phase:"Work", visitId:"before", attempt,
    state:attempt === 1 ? "retrying" : "completed", startMs:100 * attempt, endMs:100 * attempt + 10,
  }));
  const app = mount(t, { snapshot:state });
  await waitFor(() => app.streams.length > 0);
  const rows = () => [...app.document.querySelectorAll('#gantt [data-ask="' + A + '"]')];
  assert.equal(rows().length, 1);
  assert.match(rows()[0].textContent, /восстановлен/i);
  assert.doesNotMatch(rows()[0].textContent, /№/);
  assert.equal(rows()[0].querySelector("rect"), null);
  app.click("#graph-reset");
  assert.deepEqual(rows().filter(row => row.querySelector("rect")).map(row => row.dataset.attempt), ["1","2"]);
  assert.match(rows()[0].textContent, /повтор/i);
  rows()[0].click();
  assert.match(app.document.getElementById("agent-detail").textContent, /повтор/i);
});

test("discarding a selected attempt keeps the console and clipboard scoped until explicit reset", async t => {
  const state = snapshot();
  state.monitor.attempts = [{ askId:A, executionId:"run", phase:"Work", attempt:1, state:"completed" }];
  const app = mount(t, { snapshot:state });
  await app.ready();
  app.click('#gantt [data-ask="' + A + '"]');
  await app.flush();
  state.monitor.attempts = [];
  state.monitor.attemptsDiscarded = 1;
  state.monitor.agents.shift();
  app.emit(state);
  await app.flush();
  app.click("#copy-output");
  await app.flush();
  assert.match(app.copied[0], /Public progress/);
  assert.doesNotMatch(app.copied[0], /checker final answer/);
  assert.match(app.document.getElementById("agent-detail").textContent, /попытк.*нет в снимке/i);
  assert.equal(app.document.getElementById("all-agents").getAttribute("aria-pressed"), "false");
  app.click("#all-agents");
  await app.flush();
  assert.match(app.document.getElementById("output").textContent, /checker final answer/);
});

test("timeline filters by visit while spend uses journal totals beyond the retained attempts", async t => {
  const state = snapshot();
  state.phaseInstances = ["a","b","c"].map((visitId, i) => ({ name:"Work", visitId, loop:1, iteration:i+1 }));
  state.monitor.agents[0].visitId = "b";
  state.monitor.attempts = ["a","b","c"].map((visitId, i) => ({
    askId:A, phase:"Work", visitId, executionId:"e" + i, attempt:i + 1, state:"completed", startMs:i * 100, endMs:i * 100 + 50,
  }));
  state.estimatedUSD = 0.1234;
  state.monitor.attemptsDiscarded = 1;
  state.usageBreakdown = {
    tokens:321, cachedTokens:88, byModel:[{ model:"model-a", tokens:300, cachedTokens:88 }, { tokens:21 }],
    byPhase:[{ phase:"Work", tokens:321, cachedTokens:88 }], byVisit:[{ visitId:"b", tokens:75 }],
  };
  const app = mount(t, { snapshot:state });
  await app.flush();
  const doc = app.document, chart = doc.getElementById("gantt");
  assert.ok(chart, "attempt timeline");
  const attempts = () => Array.from(chart.querySelectorAll('[data-ask="' + A + '"]'), row => row.dataset.attempt);
  assert.deepEqual(attempts(), ["3"]);
  app.click("#passes button:nth-child(3)");
  assert.deepEqual(attempts(), ["2"]);
  assert.match(chart.querySelector(".gantt-row").textContent, /проход 2/);
  assert.match(chart.textContent, /неполн|сокращ/i);
  const usage = doc.getElementById("usage-breakdown");
  assert.match(usage.textContent, /0[.,]1234.*321.*88/);
  assert.match(usage.textContent, /Work.*75/);
  assert.match(usage.textContent, /model-a.*300.*88/);
  assert.doesNotMatch(usage.textContent, /undefined|NaN/);
  assert.equal(doc.getElementById("tokens").textContent, "321");
  assert.equal(doc.getElementById("cached").textContent, "88");
  app.click("#passes button:nth-child(2)");
  assert.deepEqual(attempts(), ["1"]);
  app.click("#graph-reset");
  assert.deepEqual(attempts(), ["1","2","3"]);
});

test("reused attempt numbers across executions do not mix unlinked output or fabricate missing time", async t => {
  const state = snapshot();
  state.monitor.attempts = ["old","new"].map(executionId => ({
    askId:A, executionId, phase:"Work", attempt:1, state:"completed", queuedMs:null, startMs:100, endMs:90,
  }));
  const app = mount(t, { snapshot:state });
  await app.ready();
  const doc = app.document;
  assert.equal(doc.querySelector("#gantt rect"), null);
  const rows = () => [...doc.querySelectorAll('#gantt [data-ask="' + A + '"]')];
  rows()[1].click();
  await app.flush();
  assert.deepEqual(rows().map(row => row.getAttribute("aria-pressed")), ["false","true"]);
  assert.doesNotMatch(doc.getElementById("output").textContent, /Public progress/);
  assert.match(doc.getElementById("output").textContent, /разделить|различить/);
  state.monitor.attempts.shift();
  state.monitor.attemptsDiscarded = 1;
  app.emit(state);
  assert.match(doc.getElementById("output").textContent, /разделить|различить/);
  rows()[0].click();
  await app.flush();
  app.click("#copy-output");
  await app.flush();
  assert.doesNotMatch(app.copied[0], /Public progress|tests: ok/);
  app.click("#all-agents");
  await app.flush();
  assert.match(doc.getElementById("output").textContent, /Public progress/);
});

test("nested passes match individual visits across parallel branches, output and refresh", async t => {
  const state = snapshot();
  state.phaseGraph.nodes[0].id = state.phaseGraph.nodes[0].label = "Test";
  state.phaseGraph.edges = [{ from:"Test", to:"Next", kind:"control" }];
  const visit = (outer, visitId) => ({
    name:"Test", visitId, loop:20, iteration:1, loopPath:[{ loop:10, iteration:outer }, { loop:20, iteration:1 }],
  });
  state.phaseInstances = [
    visit(1, "left"), { ...visit(2, "right"), branchId:"if-23-then", exitReason:"continue" },
    { ...visit(3, "next"), previousVisitId:"right", exitReason:"break" },
  ];
  const [left, right, unknown] = state.monitor.agents;
  Object.assign(left, { phase:"Test", visitId:"left", state:"running" });
  Object.assign(right, { phase:"Test", visitId:"right", state:"completed" });
  unknown.phase = "Test";
  const output = records().map(event => ({ ...event, visitId:event.askId === A ? "left" : "right" }));
  const app = mount(t, { snapshot:state, output, asset:true });
  await app.flush();
  await waitFor(() => app.streams.length > 0);
  const doc = app.document;
  const rows = () => Array.from(doc.querySelectorAll("#agents button[data-ask]"), row => row.dataset.ask);
  const attempt = [...doc.querySelectorAll("#passes button")].find(button => button.textContent.includes("2.1"));
  assert.ok(attempt, "nested pass 2.1");
  attempt.click();
  await app.flush();
  assert.deepEqual(rows(), [B]);
  assert.match(doc.getElementById("output").textContent, /checker final answer/);
  assert.doesNotMatch(doc.getElementById("output").textContent, /Public progress/);
  assert.match(doc.getElementById("route").textContent, /continue/);
  assert.match(doc.getElementById("route").textContent, /then/);
  app.click("#graph-plan");
  assert.ok(doc.querySelector(".edge.control"));
  app.click("#graph-actual");
  assert.equal(doc.querySelector(".edge.control"), null);
  assert.ok(doc.querySelector(".edge.loop"));
  app.click('#agents button[data-ask="' + B + '"]');
  assert.ok(doc.querySelector('[data-phase="Test"].selected'));
  assert.match(doc.getElementById("phase-detail").textContent, /1 агент · 1 запрос/);
  state.monitor.agents.reverse();
  left.state = "completed";
  state.phaseGraph.nodes[0].state = "settled";
  app.emit(state);
  assert.deepEqual(rows(), [B]);
  assert.equal(doc.querySelector("#agents button").getAttribute("aria-pressed"), "true");
  app.click("#agent-phase-clear");
  assert.deepEqual(rows(), [C, B, A]);
  assert.equal(doc.querySelectorAll(".edge").length, 1, "only the right-to-next transition was recorded");
  app.click("#theme-toggle");
  assert.equal(doc.documentElement.dataset.theme, "light");
  app.click('#agents button[data-ask="' + A + '"]');
  assert.match(doc.querySelector('#passes [aria-pressed=true]').textContent, /1\.1/);
  assert.deepEqual(rows(), [A]);
});

test("reusing an ask id on resume does not merge output from separate visits", async t => {
  const state = snapshot();
  state.phaseInstances = [
    { name:"Work", visitId:"before", loop:1, iteration:1, historical:true },
    { name:"Work", visitId:"now", loop:1, iteration:1 },
  ];
  state.monitor.agents[0].visitId = "now";
  state.monitor.attempts = [
    { askId:A, executionId:"before", visitId:"before", phase:"Work", attempt:1, state:"errored", startMs:10, endMs:20 },
    { askId:A, executionId:"now", visitId:"now", phase:"Work", attempt:2, state:"running", startMs:100 },
  ];
  const output = [
    { ...records()[0], visitId:"before", kind:"error", text:"old failure" },
    { ...records()[1], text:"unknown visit" },
    { ...records()[2], visitId:"now", kind:"result", text:"current result" },
  ];
  const app = mount(t, { snapshot:state, output });
  await waitFor(() => app.streams.length > 0);
  const consoleText = () => app.document.getElementById("output").textContent;
  for (const button of ["#passes button:nth-child(2)", "#agents [data-ask]"]) {
    app.click(button);
    await app.flush();
    assert.match(consoleText(), /current result/);
    assert.doesNotMatch(consoleText(), /old failure|unknown visit/);
  }
  app.click("#graph-reset");
  await app.flush();
  assert.match(consoleText(), /old failure.*unknown visit.*current result/s);
  app.click('#gantt [data-ask="' + A + '"][data-attempt="1"]');
  await app.flush();
  assert.match(consoleText(), /old failure/);
  assert.doesNotMatch(consoleText(), /unknown visit|current result/);
  assert.match(app.document.getElementById("agent-detail").textContent, /Ошибка/);
  assert.doesNotMatch(app.document.getElementById("agent-detail").textContent, /PID 123/);
  state.monitor.agents.shift();
  app.emit(state);
  assert.match(consoleText(), /old failure/);
  assert.equal(app.document.querySelector("#gantt [aria-pressed=true]").dataset.ask, A);
});

test("a pass keeps the plan layout without drawing planned edges through other nodes", async t => {
  const state = snapshot();
  const labels = ["План", "Реализация", "Тесты", "Ревью", "Результат"];
  state.phaseGraph.nodes = labels.map(id => ({ id, label:id, state:"settled" }));
  state.phaseGraph.edges = labels.slice(1).map((to, i) => ({ from:labels[i], to, kind:"control" }));
  state.phaseGraph.edges.push({ from:"Ревью", to:"Реализация", kind:"loop" });
  state.phaseInstances = [
    ...labels.slice(1, 4).map((name, i) => ({ name, visitId:"v" + i, previousVisitId:"v" + (i-1), loop:5, iteration:2 })),
    { name:"Реализация", visitId:"v3", previousVisitId:"v2", loop:5, iteration:3 },
  ];
  const app = mount(t, { snapshot:state });
  Object.defineProperty(app.document.getElementById("graph"), "clientWidth", { value:1080 });
  await waitFor(() => app.streams.length > 0);
  app.click("#passes button:nth-child(2)");
  const positions = () => Array.from(app.document.querySelectorAll(".phase-node"), n => n.getAttribute("transform"));
  const observed = positions();
  assert.ok(Number(app.document.querySelector(".phase-svg").getAttribute("width")) <= 1080);
  assert.equal(app.document.querySelectorAll(".edge").length, 3);
  assert.ok(app.document.querySelector('.edge.loop[data-from="Ревью"][data-to="Реализация"]'));
  app.click("#graph-plan");
  assert.deepEqual(observed, positions());
  const x = observed.map(point => Number(point.match(/\d+/)[0]));
  assert.ok(x.every((value, i) => !i || value > x[i-1]));
});

test("focus survives list narrowing and a refresh while browsing other passes", async t => {
  const state = snapshot();
  state.phaseInstances = ["a", "b"].map((visitId, i) => ({ name:"Work", visitId, loop:1, iteration:i+1 }));
  state.monitor.agents[0].visitId = "a";
  state.monitor.agents[1].visitId = "b";
  const app = mount(t, { snapshot:state });
  await waitFor(() => app.streams.length > 0);
  const doc = app.document, list = doc.getElementById("agents");
  let focused;
  t.mock.method(app.window.Element.prototype, "focus", function() { focused = this; });
  Object.defineProperty(doc, "activeElement", { get:() => focused?.isConnected ? focused : doc.body });
  const replace = list.replaceChildren;
  t.mock.method(list, "replaceChildren", function(...buttons) {
    if (this.contains(focused)) focused = undefined;
    return replace.apply(this, buttons);
  });
  app.click("#graph-reset");
  const row = list.querySelector('[data-ask="' + B + '"]');
  row.focus();
  row.click();
  assert.ok(doc.activeElement === row);
  doc.querySelector("#passes button:nth-child(2)").focus();
  state.phaseGraph.nodes[0].state = "settled";
  app.emit(state);
  assert.ok(doc.activeElement === doc.querySelector("#passes button:nth-child(2)"));
  assert.equal(doc.querySelector("#passes button:nth-child(3)").getAttribute("aria-pressed"), "true");
});

test("the shared graph traces one pass, keeps the selection on refresh and excludes earlier executions", async t => {
  const state = snapshot();
  state.phaseInstances = [
    { name:"Next", loop:0, iteration:9, historical:true },
    { name:"Work", loop:0, iteration:1, visitId:"one", exitReason:"continue" },
    { name:"Work", loop:0, iteration:2, visitId:"two", previousVisitId:"one" },
    { name:"Next", loop:0, iteration:2, visitId:"three", previousVisitId:"two" },
  ];
  state.phaseGraph.nodes[1].state = "settled";
  const app = mount(t, { snapshot:state, asset:true });
  await waitFor(() => app.streams.length > 0);
  const doc = app.document;
  assert.equal(doc.querySelectorAll("#passes button").length, 3);
  assert.match(doc.getElementById("route").textContent, /Work → Next/);
  app.click("#passes button:nth-child(2)");
  assert.match(doc.getElementById("route").textContent, /повтор после «Work»/);
  assert.ok(doc.querySelector(".edge.loop.traced"));
  assert.match(doc.querySelector('[data-phase="Next"]').textContent, /Пропуск/);
  state.phaseGraph.nodes[0].state = "settled";
  app.emit(state);
  assert.match(doc.querySelector('#passes [aria-pressed=true]').textContent, /Попытка 1/);
  app.click("#next-pass");
  assert.match(doc.getElementById("route").textContent, /Попытка 2/);
  app.click("#passes button");
  assert.equal(doc.getElementById("next-pass").parentElement.hidden, true);
});

test("legacy loop visits retain labels without claiming transitions or matching unrelated calls", async t => {
  const state = snapshot();
  state.phaseInstances = [{ name:"Work", loop:0, iteration:1 }, { name:"Next", loop:0, iteration:1 }];
  const app = mount(t, { snapshot:state });
  await app.ready();
  app.click("#graph-actual");
  assert.equal(app.document.querySelector(".edge"), null);
  assert.match(app.document.getElementById("graph-note").textContent, /не записан/);
  assert.equal(app.document.querySelectorAll("#agents button").length, 3);
  app.click("#passes button:nth-child(2)");
  await app.flush();
  assert.equal(app.document.querySelectorAll("#agents button").length, 0);
  assert.doesNotMatch(app.document.getElementById("output").textContent, /Public progress/);
  app.click("#graph-reset");
  assert.equal(app.document.querySelectorAll("#agents button").length, 3);
});

test("parallel visits of the same marker in one pass can be inspected separately", async t => {
  const state = snapshot();
  const [left, right] = state.monitor.agents;
  left.visitId = "left";
  right.visitId = "right";
  state.phaseInstances = [
    { name:"Work", visitId:"left", loop:1, iteration:1, branchId:"if-1-then" },
    { name:"Work", visitId:"right", loop:1, iteration:1, branchId:"if-1-else", exitReason:"break" },
    { name:"Next", visitId:"step", previousVisitId:"left", loop:1, iteration:1, exitReason:"continue" },
    { name:"Work", visitId:"after", previousVisitId:"step", loop:1, iteration:2 },
  ];
  const app = mount(t, { snapshot:state });
  await waitFor(() => app.streams.length > 0);
  app.click("#passes button:nth-child(2)");
  app.click('[data-phase="Work"]');
  app.click('#visit-choices [data-visit="right"]');
  assert.deepEqual(Array.from(app.document.querySelectorAll("#agents button"), row => row.dataset.ask), [B]);
  assert.equal(app.document.querySelectorAll(".edge").length, 0);
  const route = () => app.document.getElementById("route").textContent;
  assert.match(route(), /else.*break/);
  assert.doesNotMatch(route(), /then|continue|Next|повтор/);
  assert.equal(app.document.getElementById("next-pass").textContent, "Все фазы");
  app.click('#agents button[data-ask="' + B + '"]');
  const focus = t.mock.method(app.window.Element.prototype, "focus");
  app.click("#agent-phase-link");
  assert.ok(focus.mock.calls.some(call => call.this === app.document.querySelector(".phase-node.selected")));
  app.click('#visit-choices [data-visit="left"]');
  assert.deepEqual(Array.from(app.document.querySelectorAll("#agents button"), row => row.dataset.ask), [A]);
  assert.match(route(), /then.*→ Next.*continue/);
  assert.doesNotMatch(route(), /else|break/);
  assert.equal(app.document.querySelectorAll(".edge").length, 2);
});

test("theme reveal starts at the button, covers the far corner and respects reduced motion", async t => {
  const app = mount(t);
  await app.ready();
  const { document, window } = app;
  const root = document.documentElement;
  const toggle = document.getElementById("theme-toggle");
  assert.equal(root.dataset.theme, "dark");
  toggle.getBoundingClientRect = () => ({ left:70, top:0, width:20, height:20 });
  let animation, reduced = false;
  window.matchMedia = () => ({ matches:reduced });
  window.innerWidth = 100;
  window.innerHeight = 70;
  document.startViewTransition = apply => { apply(); return { ready:Promise.resolve() }; };
  root.animate = (frames, options) => { animation = { frames, options }; };
  toggle.click();
  await app.flush();
  assert.equal(root.dataset.theme, "light");
  assert.deepEqual(animation.frames.clipPath, ["circle(0px at 80px 10px)", "circle(100px at 80px 10px)"]);
  assert.equal(animation.options.pseudoElement, "::view-transition-new(root)");
  reduced = true;
  animation = undefined;
  toggle.click();
  await app.flush();
  assert.equal(root.dataset.theme, "dark");
  assert.equal(animation, undefined);
});

test("the web history table distinguishes missing usage from zero and escapes names", async t => {
  const state = snapshot();
  const runs = [
    { ...state, estimatedUSD:0.034, progress:{ total:3, done:1, failed:1, usage:0 } },
    { ...state, id:"older", name:"<img src=x>" },
  ];
  const app = mount(t, { history:() => ({ runs, nextCursor:null }) });
  await app.ready();
  app.click('nav a[href="#history-section"]');
  await app.flush();
  const [first, old] = app.document.querySelectorAll("#history-runs tr");
  assert.equal(first.querySelector("progress").getAttribute("max"), "3");
  assert.match(first.textContent, /ошибок 1/);
  assert.equal(first.children[3].textContent, "0");
  assert.equal(first.children[4].textContent, "0.0340");
  assert.equal(old.children[3].textContent, "—");
  assert.equal(old.querySelector("img"), null);
  app.emit({ ...runs[0], status:"completed", progress:{ total:3, done:3, failed:0, usage:24 } });
  const current = app.document.querySelector("#history-runs .current");
  assert.match(current.textContent, /Завершён/);
  assert.equal(current.querySelector("progress").getAttribute("value"), "3");
  assert.equal(current.children[3].textContent, "24");
});

test("the emitted classic browser asset boots independently of its module environment",async(t)=>{
  const app=mount(t,{asset:true});await app.ready();
  assert.match(app.document.getElementById("output").textContent,/Public progress/);
  assert.equal(app.document.getElementById("notice").hidden,true);
});

test("the panel automatically renders agent states, workspace and unknown usage without chart definitions",async(t)=>{
  const app=mount(t);await app.ready();
  const text=app.document.getElementById("agents").textContent;
  for(const name of ["reader","checker","writer"])assert.ok(text.includes(name));
  assert.match(text,/очеред/i);assert.match(text,/работ|выполн/i);
  assert.match(app.document.getElementById("workspace").textContent,/actual-project/);
  assert.match(app.document.getElementById("tokens").textContent,/≥/);
  app.click('[data-ask="'+A+'"]');await app.flush();
  assert.match(app.document.getElementById("agent-detail").textContent,/123/);
  assert.match(app.document.getElementById("agent-detail").textContent,/0\.173\.0/);
  assert.ok(app.document.getElementById("output").textContent.includes("Public progress"));
  assert.equal(app.document.getElementById("output").querySelector("img"),null);
});

test("agent selection, output filters, search and phase filtering operate on real rendered output",async(t)=>{
  const app=mount(t);await app.ready();
  app.click('[data-ask="'+B+'"]');await app.flush();
  assert.match(app.document.getElementById("output").textContent,/checker final answer/);
  assert.ok(!app.document.getElementById("output").textContent.includes("Public progress"));
  assert.ok(app.requests.some(url=>url.searchParams.get("ask")===B));
  app.click("#all-agents");await app.flush();
  app.input("#output-kind","command","change");
  assert.match(app.document.getElementById("output").textContent,/tests: ok/);
  assert.ok(!app.document.getElementById("output").textContent.includes("public diagnostic"));
  app.input("#output-kind","all","change");app.input("#output-search","DIAGNOSTIC");
  assert.match(app.document.getElementById("output").textContent,/public diagnostic/);
  assert.ok(!app.document.getElementById("output").textContent.includes("tests: ok"));
  app.input("#output-search","");app.click('[data-phase="Next"]');
  assert.equal(app.document.querySelectorAll("#agents button[data-ask]").length,1);
  assert.match(app.document.getElementById("agents").textContent,/writer/);
  app.click("#agent-phase-clear");
  assert.equal(app.document.querySelectorAll("#agents button[data-ask]").length,3);
  const hash=app.location.hash;app.click('nav a[href="#monitor-section"]');assert.equal(app.location.hash,hash);
});

test("agent state filters count requests within the current search and phase",async(t)=>{
  const app=mount(t);await app.ready();
  const state=structuredClone(app.state),[reader,checker,writer]=state.monitor.agents;
  const failed="ask-"+"d".repeat(24),unknown="ask-"+"e".repeat(24);
  const starting="ask-"+"f".repeat(24),retrying="ask-"+"0".repeat(24);
  checker.state="waiting_question";
  state.monitor.agents.push(
    {...reader,id:failed,agent:"reader-error",state:"errored"},
    {...reader,id:unknown,agent:"reader-unknown",state:"unknown"},
    {...writer,id:starting,agent:"reader-start",state:"starting"},
    {...reader,id:retrying,agent:"reader-retry",state:"retrying"},
  );
  app.emit(state);
  const filter=app.document.querySelector("#agent-state-filter");
  assert.ok(filter,"agents need a status filter");
  const rows=()=>Array.from(app.document.querySelectorAll("#agents button[data-ask]"),(row)=>row.dataset.ask).sort();
  const count=(value,expected)=>assert.match(filter.querySelector('option[value="'+value+'"]').textContent,new RegExp("\\b"+expected+"\\b"));
  count("all",7);count("waiting_question",1);count("errored",1);count("active",4);
  app.input("#agent-state-filter","waiting_question","change");assert.deepEqual(rows(),[B]);
  app.input("#agent-state-filter","errored","change");assert.deepEqual(rows(),[failed]);
  app.input("#agent-state-filter","active","change");assert.deepEqual(rows(),[A,C,starting,retrying].sort());
  app.input("#agent-search","reader");
  app.click('[data-phase="Work"]');await app.flush();
  assert.deepEqual(rows(),[A,retrying].sort());
  count("all",4);count("waiting_question",0);count("errored",1);count("active",2);
});

test("a selected agent exposes a jump that focuses the output heading",async(t)=>{
  const app=mount(t);await app.ready();
  const jump=app.document.getElementById("agent-output-link");
  assert.ok(jump,"the agent list needs a jump to the output");
  assert.equal(jump.hidden,true);
  app.click('[data-ask="'+A+'"]');await app.flush();
  assert.equal(jump.hidden,false);
  assert.equal(jump.getAttribute("href"),"#output-title");
  const heading=app.document.getElementById("output-title");
  const focus=t.mock.method(heading,"focus");
  app.click("#agent-output-link");
  assert.equal(focus.mock.callCount(),1);
  app.click("#all-agents");assert.equal(jump.hidden,true);
});

test("an in-flight output response cannot change the console while display is paused",async(t)=>{
  let release,requested=false;const gate=new Promise(resolve=>{release=resolve;});
  const late={id:5,askId:A,agent:"reader",seq:1,attempt:1,kind:"message",text:"late while paused"};
  const app=mount(t,{respond:async(url)=>{if(url.searchParams.get("after")==="4"){requested=true;await gate;return {ok:true,json:async()=>({events:[late],nextCursor:5,lastCursor:5,hasMore:false,truncated:false})};}}});
  await app.ready();const previous=app.document.getElementById("output").textContent;
  const next=structuredClone(app.state);next.monitor.outputCursor=5;app.emit(next);await waitFor(()=>requested);
  app.click("#pause");release();await app.flush();
  assert.equal(app.document.getElementById("output").textContent,previous);
  app.click("#pause");await app.flush();
  assert.match(app.document.getElementById("output").textContent,/late while paused/);
});

test("a rejected output request preserves the pause status",async(t)=>{
  let release,requested=false;
  const gate=new Promise(resolve=>{release=resolve;});t.after(release);
  const app=mount(t,{respond:async(url)=>{
    if(url.searchParams.get("after")==="4"&&!requested){
      requested=true;await gate;
      throw new Error("Output request timed out");
    }
  }});
  await app.ready();
  app.output.push({...records()[0],id:5,text:"recovered output"});
  const next=structuredClone(app.state);next.monitor.outputCursor=5;
  app.emit(next);await waitFor(()=>requested);
  app.click("#pause");
  const status=app.document.getElementById("output-status");
  const paused=status.textContent;
  assert.match(paused,/Отображение на паузе/);
  release();await app.flush();
  assert.equal(status.textContent,paused);
  app.click("#pause");await app.flush();
  assert.match(app.document.getElementById("output").textContent,/recovered output/);
});

test("a paused dispatch queue can be inspected with live or frozen display", async t => {
  const app = mount(t);
  await app.ready();
  const status = app.document.getElementById("run-status");
  app.emit({ ...app.state, pauseState: "pausing" });
  assert.match(status.textContent, /Завершаются операции/);
  app.click("#pause");
  app.emit({ ...app.state, pauseState: "paused" });
  assert.match(status.textContent, /Завершаются операции/);
  assert.doesNotMatch(app.document.getElementById("connection").textContent, /исполнение продолжается/);
  app.click("#pause");
  assert.equal(status.textContent, "Очередь на паузе");
  assert.equal(app.document.getElementById("pause").getAttribute("aria-pressed"), "false");
  app.emit({ ...app.state, status: "waiting_holes" });
  assert.match(status.textContent, /Ожидает продолжения.*Очередь на паузе/);
});

test("display pause, follow and copy never stop work or lose incoming output",async(t)=>{
  const app=mount(t);await app.ready();
  const consoleView=app.document.getElementById("output");
  Object.defineProperty(consoleView,"scrollHeight",{get:()=>1000,configurable:true});
  app.click("#follow");consoleView.scrollTop=37;
  app.click("#pause");
  app.output.push({id:5,askId:A,agent:"reader",seq:1,attempt:1,kind:"message",text:"new live output"});
  const next=structuredClone(app.state);next.monitor.outputCursor=5;app.emit(next);await app.flush();
  assert.ok(!consoleView.textContent.includes("new live output"));
  app.click("#pause");await app.flush();
  assert.match(consoleView.textContent,/new live output/);assert.equal(consoleView.scrollTop,37);
  app.click("#copy-output");await app.flush();
  assert.equal(app.copied.at(-1),consoleView.textContent);
  assert.ok(app.requests.every(url=>["/api/snapshot","/api/output"].includes(url.pathname)));
});

test("disconnected or unowned records are unconfirmed, and quiet-time labels use real elapsed time",async(t)=>{
  const app=mount(t);await app.ready();
  app.click('[data-ask="'+A+'"]');await app.flush();
  app.tick(30000);
  assert.match(app.document.getElementById("agent-detail").textContent,/33/);
  const before=app.document.getElementById("output").textContent;
  app.streams.at(-1).onerror();await app.flush();
  assert.match(app.document.getElementById("agents").textContent,/подтверж|неизвест/i);
  assert.equal(app.document.getElementById("output").textContent,before);
  const passive=structuredClone(app.state);passive.monitor.owned=false;app.emit(passive);await app.flush();
  assert.match(app.document.getElementById("run-status").textContent,/подтверж|неизвест/i);
  assert.match(app.document.getElementById("agents").textContent,/подтверж|неизвест/i);
  assert.ok(!app.document.getElementById("agents").textContent.includes("thinking"));
});

test("resuming display while disconnected does not restore an unconfirmed running label",async(t)=>{
  const app=mount(t);await app.ready();app.click("#pause");app.streams.at(-1).onerror();app.click("#pause");
  assert.match(app.document.getElementById("run-status").textContent,/подтверж|неизвест/i);
  assert.match(app.document.querySelector('[data-ask="'+C+'"] .agent-time').textContent,/снимок/i);
});

test("undefined reports and a zero workflow result remain renderable",async(t)=>{
  const state=snapshot();state.result=0;state.reports=[{item:undefined},{item:null}];
  const app=mount(t,{snapshot:state});await app.flush();
  assert.equal(app.document.getElementById("notice").hidden,true);
  assert.equal(app.document.getElementById("result").textContent,"0");
  assert.match(app.document.getElementById("reports").textContent,/undefined/);
});

test("final results, untagged reports and artifact paths are visible as safe text without execution links",async(t)=>{
  const state=snapshot();state.status="completed";state.result={conclusion:"Workflow complete"};
  state.reports=[{item:{note:'<img src=x onerror="window.__unsafe=true">'}}];
  state.artifacts=[{id:"report",title:"Final report",kind:"file",path:"C:\\project\\report.html",primary:true,version:2}];
  state.artifactVersions=[{id:"report",version:1,preview:true},{id:"report",version:2,preview:true}];
  const app=mount(t,{snapshot:state});await app.ready();
  assert.match(app.document.getElementById("result").textContent,/Workflow complete/);
  assert.match(app.document.getElementById("reports").textContent,/onerror/);
  assert.match(app.document.getElementById("artifacts").textContent,/report\.html/);
  assert.equal(app.document.getElementById("reports").querySelector("img"),null);
  const links=Array.from(app.document.querySelectorAll("#artifacts .artifact-entry > .artifact-actions a"),(item)=>new URL(item.getAttribute("href"),"http://127.0.0.1"));
  assert.deepEqual(links.map((url)=>url.searchParams.get("mode")),["preview","download"]);
  for(const url of links){
    assert.equal(url.pathname,"/api/artifact");
    assert.equal(url.searchParams.get("id"),"report");
    assert.equal(url.searchParams.get("version"),"2");
    assert.equal(url.searchParams.has("path"),false);
  }
  assert.equal(app.window.__unsafe,undefined);
  const older = app.document.querySelector("#artifacts details a");
  assert.ok(older, "the viewer exposes the prior publication");
  assert.equal(new URL(older.getAttribute("href"), "http://127.0.0.1").searchParams.get("version"), "1");
  const htmlPreview=app.document.getElementById("html-preview"),frame=app.document.getElementById("artifact-html-frame");
  assert.ok(htmlPreview && frame,"HTML preview belongs in a dedicated iframe");
  assert.equal(htmlPreview.hidden,true);
  assert.equal(frame.getAttribute("sandbox"),"");
  assert.equal(frame.getAttribute("referrerpolicy"),"no-referrer");
  assert.equal(frame.hasAttribute("allow"),false);
  assert.equal(frame.hasAttribute("src"),false);
  app.click("#artifacts .artifact-entry > .artifact-actions button[data-html-preview]");
  assert.equal(htmlPreview.hidden,false);
  const rendered=new URL(frame.getAttribute("src"),"http://127.0.0.1");
  assert.equal(rendered.pathname,"/api/artifact/html");
  assert.deepEqual(Object.fromEntries(rendered.searchParams),{run:state.id,token:"0".repeat(64),id:"report",version:"2"});
  app.click("#close-html-preview");
  assert.equal(htmlPreview.hidden,true);
  assert.equal(frame.hasAttribute("src"),false);
  const overview=app.document.getElementById("run-overview");
  assert.ok(overview,"the workflow result belongs in the overview");
  assert.match(overview.textContent,/Workflow complete/);
  assert.match(overview.textContent,/Final report/);
  assert.ok(overview.textContent.includes("C:\\project\\report.html"));
  const failure=structuredClone(state);failure.status="errored";failure.error={message:"Workflow failed"};
  app.emit(failure);
  const error=overview.querySelector("#run-error");
  assert.ok(error,"the workflow error belongs in the overview");
  assert.equal(error.hidden,false);
  assert.match(error.textContent,/Workflow failed/);
});

test("questions and continuation requests stay visible and copyable while the workflow runs",async(t)=>{
  const state=snapshot();state.monitor.agents[1].state="waiting_question";
  const question={id:"q-review-1",agent:"checker",question:"Which threshold should I use?\nKeep this second line."};
  const hole={id:"hole-next-2",name:"Continue",prompt:"Review these inputs.\nSend the next decision."};
  state.questions=[question];state.holes=[hole];
  const app=mount(t,{snapshot:state});await app.ready();
  const headings=app.document.querySelectorAll("#run-overview, #monitor-section");
  assert.deepEqual(Array.from(headings,(section)=>section.id),["run-overview","monitor-section"]);
  const pending=headings[0].querySelector("#pending-actions");
  assert.ok(pending,"pending actions belong in the top overview");
  assert.equal(pending.hidden,false);
  assert.match(app.document.getElementById("run-status").textContent,/Выполняется/);
  assert.equal(app.document.querySelector('[data-ask="'+A+'"]').dataset.state,"running");
  assert.equal(app.document.querySelector('[data-ask="'+B+'"]').dataset.state,"waiting_question");
  const buttons=Array.from(pending.querySelectorAll("button"));
  for(const [label,id,message] of [
    ["Скопировать вопрос для Codex",question.id,question.question],
    ["Скопировать запрос для Codex",hole.id,hole.prompt],
  ]){
    const button=buttons.find((candidate)=>candidate.textContent.trim()===label);
    assert.ok(button,label);button.click();await app.flush();
    const copied=app.copied.at(-1);
    const data=JSON.parse(copied.slice(copied.indexOf('\n\n')+2));
    assert.equal(data.run_id,state.id);
    assert.equal(data.action_id,id);
    assert.equal(data.text,message);
    assert.ok(!copied.includes(new URLSearchParams(app.location.hash.slice(1)).get("token")),"copied action must omit the viewer token");
    assert.ok(Array.from(app.document.querySelectorAll('[role="status"]')).some((status)=>/скопирован/i.test(status.textContent)));
  }
  app.emit({...state,status:"stopped"});
  assert.equal(pending.hidden,true,"questions from a stopped run are no longer actionable");
  assert.equal(headings[0].hidden,true);
});

test("a late output response from an old selection cannot overwrite the newly selected agent",async(t)=>{
  let release;const delayed=new Promise(resolve=>{release=resolve;});
  const app=mount(t,{respond:async(url)=>{if(!url.searchParams.has("ask")){await delayed;return {ok:true,json:async()=>({events:[records()[0]],nextCursor:4,hasMore:false,truncated:false})};}}});
  await waitFor(()=>app.document.querySelectorAll("#agents button[data-ask]").length===3);
  app.click('[data-ask="'+B+'"]');await app.flush();
  assert.match(app.document.getElementById("output").textContent,/checker final answer/);
  release();await app.flush();
  assert.match(app.document.getElementById("output").textContent,/checker final answer/);
  assert.ok(!app.document.getElementById("output").textContent.includes("Public progress"));
});

test("a missing selected request resets the console after display resumes",async(t)=>{
  let release,requested=false;
  const delayed=new Promise(resolve=>{release=resolve;});t.after(release);
  const app=mount(t,{respond:async(url)=>{
    if(url.searchParams.get("ask")===A&&url.searchParams.get("after")==="4"){
      requested=true;await delayed;
      return {ok:true,json:async()=>({events:[{...records()[0],id:5,text:"late output from removed request"}],nextCursor:5})};
    }
  }});
  await app.ready();app.click('[data-ask="'+A+'"]');await app.flush();
  const next=structuredClone(app.state);next.monitor.outputCursor=5;
  app.output.push({...records()[3],id:5,text:"another agent is still running"});
  app.emit(next);await waitFor(()=>requested);
  app.click("#pause");
  next.monitor.agents=next.monitor.agents.filter((agent)=>agent.id!==A);
  app.emit(next);
  assert.match(app.document.getElementById("output-title").textContent,/reader/);
  app.click("#pause");await app.flush();
  assert.equal(app.document.getElementById("all-agents").getAttribute("aria-pressed"),"true");
  assert.equal(app.document.getElementById("agent-output-link").hidden,true);
  assert.match(app.document.getElementById("output-title").textContent,/все агенты/);
  assert.match(app.document.getElementById("output").textContent,/another agent is still running/);
  assert.equal(app.requests.at(-1).searchParams.has("ask"),false);
  assert.equal(app.requests.at(-1).searchParams.get("after"),"0");
  release();await app.flush();
  assert.doesNotMatch(app.document.getElementById("output").textContent,/late output from removed request/);
});

test("output failures retain the previous console and show an explicit retention warning",async(t)=>{
  let failing=false;
  const app=mount(t,{truncated:true,respond:async()=>failing?{ok:false,status:503,json:async()=>({error:"Output temporarily unavailable"})}:undefined});
  await app.ready();
  assert.match(app.document.getElementById("output-status").textContent,/огранич|удален|сокращ|часть/i);
  const previous=app.document.getElementById("output").textContent;
  failing=true;const next=structuredClone(app.state);next.monitor.outputCursor=5;app.emit(next);await app.flush();
  assert.equal(app.document.getElementById("output").textContent,previous);
  assert.match(app.document.getElementById("output-status").textContent,/temporarily unavailable/);
});

test("chart rendering plots signed line values, tails large bars and safely handles empty charts",async(t)=>{
  const state=snapshot();state.dashboards=[
    {id:"line",title:"Signed values <script>",mode:"stream",type:"line",xLabel:"Round",yLabel:"Value",points:[{label:"low",value:-5},{label:"high",value:10}],invalidItems:2},
    {id:"bars",title:"Bars",mode:"static",type:"bar",xLabel:"Round",yLabel:"Value",points:Array.from({length:205},(_,i)=>({label:"round-"+i,value:i===0?1_000_000:i}))},
    {id:"empty",title:"Empty",mode:"stream",type:"line",points:[]},
  ];
  const app=mount(t,{snapshot:state});await app.ready();
  const line=app.document.querySelector('[data-chart="line"]');
  assert.equal(line.querySelector('.series').getAttribute("points"),"58,185 648,25");
  assert.equal(line.querySelectorAll("tbody tr").length,2);assert.match(line.textContent,/некорректных записей: 2/);
  assert.equal(line.querySelector("script"),null);
  const bars=app.document.querySelector('[data-chart="bars"]');
  const columns=Array.from(bars.querySelectorAll(".bar"));
  assert.equal(columns.length,200);
  assert.equal(columns[0].querySelector("title").textContent,"round-5: 5");
  assert.equal(columns.at(-1).getAttribute("height"),"160","the hidden outlier must not scale the visible bars");
  const labels=Array.from(bars.querySelectorAll("svg text"),(label)=>label.textContent);
  assert.deepEqual(labels.slice(-2),["round-5","round-204"]);
  assert.equal(bars.querySelectorAll('tbody tr').length,100);
  assert.match(app.document.querySelector('[data-chart="empty"]').textContent,/Ожидание точек/);
});

test("loop graph paths, keyboard selection and analysis warnings stay interactive and escaped",async(t)=>{
  const state=snapshot();state.phaseGraph.edges.push({from:"Next",to:"Work",kind:"loop"});state.phaseGraph.warnings=[{line:9,message:"<img src=x> ambiguous flow"}];
  const app=mount(t,{snapshot:state});await app.ready();
  assert.ok(app.document.querySelector('.edge.loop').getAttribute('d').includes('C'));
  const event=new app.window.Event("keydown",{bubbles:true,cancelable:true});event.key="Enter";
  app.document.querySelector('[data-phase="Next"]').dispatchEvent(event);await app.flush();
  assert.equal(app.document.querySelectorAll("#agents button[data-ask]").length,1);
  assert.match(app.document.getElementById("graph-warnings").textContent,/Строка 9/);assert.equal(app.document.getElementById("graph-warnings").querySelector("img"),null);
  const empty=structuredClone(state);empty.phaseGraph={nodes:[],edges:[],warnings:[]};app.emit(empty);
  assert.equal(app.document.querySelector('#graph svg'),null);
});

test("a conflicting write shows its reason on the graph until the path is released", async t => {
  const state = snapshot();
  state.phaseGraph.nodes[0].writeWaits = ["v1"];
  const app = mount(t, { snapshot:state });
  await app.ready();
  const node = () => app.document.querySelector('[data-phase="Work"]');
  assert.match(node().querySelector(".node-status").textContent, /путь занят/i);
  assert.match(node().getAttribute("aria-label"), /путь занят/i);
  app.click('[data-phase="Work"]');
  assert.match(app.document.getElementById("phase-detail").textContent, /запис/i);
  app.emit(snapshot());
  assert.doesNotMatch(node().textContent, /путь занят/i);
});

test("phase stacks count distinct agents and expose branch hints on hover and selection",async(t)=>{
  const state=snapshot();
  state.phaseGraph.nodes[0].branches=["if (score < 5) → Review · else → Publish"];
  const app=mount(t,{snapshot:state});await app.ready();
  const work=()=>app.document.querySelector('[data-phase="Work"]');
  assert.equal(work().querySelectorAll("rect").length,2);
  assert.equal(app.document.querySelectorAll('[data-phase="Next"] rect').length,1);
  assert.match(work().textContent,/2 агента/);
  assert.match(work().getAttribute("aria-label"),/score < 5/);
  assert.match(work().querySelector("title").textContent,/Review · else → Publish/);
  work().dispatchEvent(new app.window.Event("focus"));
  assert.match(app.document.getElementById("phase-detail").textContent,/score < 5/);
  work().dispatchEvent(new app.window.Event("blur"));
  app.click('[data-phase="Work"]');
  assert.match(app.document.getElementById("phase-detail").textContent,/score < 5/);
  const next=structuredClone(state);
  next.monitor.agents[1].agent="reader";
  next.monitor.agents[1].seq=2;
  app.emit(next);
  assert.equal(work().querySelectorAll("rect").length,1);
  assert.equal(work().classList.contains("selected"),true);
  const batch=structuredClone(state);
  batch.monitor.agents.push(...["third","fourth","fifth"].map((agent)=>({...batch.monitor.agents[0],id:agent,agent})));
  app.emit(batch);
  assert.equal(work().querySelectorAll("rect").length,3);
  assert.match(work().textContent,/5 агентов/);
});

test("a live graph update preserves keyboard focus on the same phase",async(t)=>{
  const app=mount(t);await app.ready();
  let focused;
  t.mock.method(app.window.Element.prototype,"focus",function(){focused=this;});
  Object.defineProperty(app.document,"activeElement",{get:()=>focused?.isConnected?focused:app.document.body});
  const next=app.document.querySelector('[data-phase="Next"]');
  next.focus();
  const enter=new app.window.Event("keydown",{bubbles:true,cancelable:true});enter.key="Enter";
  next.dispatchEvent(enter);
  const state=structuredClone(app.state);state.phaseGraph.nodes[1].state="active";
  app.emit(state);await app.flush();
  const current=app.document.querySelector('[data-phase="Next"]');
  assert.equal(current.classList.contains("active"),true);
  assert.equal(current.classList.contains("selected"),true);
  assert.ok(app.document.activeElement===current,"keyboard focus should stay on phase Next");
});

test("pagination drains output and explicitly bounds a large console instead of retaining it forever",async(t)=>{
  const output=Array.from({length:520},(_,i)=>({id:i+1,askId:A,agent:"reader",seq:1,attempt:1,kind:"message",text:"row-"+String(i+1).padStart(4,"0")+" "+"x".repeat(2200)}));
  const state=snapshot();state.monitor.outputCursor=520;
  const app=mount(t,{snapshot:state,output});await app.ready();
  await waitFor(()=>app.document.getElementById("output").textContent.includes("row-0520"));
  const text=app.document.getElementById("output").textContent;
  assert.ok(!text.includes("row-0001"));assert.match(app.document.getElementById("output-status").textContent,/Часть истории/);
  assert.ok(app.requests.some(url=>url.searchParams.get("after")==="200"));assert.ok(app.requests.some(url=>url.searchParams.get("after")==="400"));
});

test("missing links, failed snapshots and malformed SSE preserve explicit errors and safe controls",async(t)=>{
  const missing=mount(t,{locationHash:""});await missing.flush();
  assert.match(missing.document.getElementById("notice-text").textContent,/приватную ссылку/);assert.equal(missing.requests.length,0);
  const failed=mount(t,{snapshotError:"Snapshot unavailable"});await failed.flush();
  assert.match(failed.document.getElementById("notice-text").textContent,/Snapshot unavailable/);
  const live=mount(t);await live.ready();
  live.streams.at(-1).listeners.get("snapshot")({data:"{"});
  assert.match(live.document.getElementById("notice-text").textContent,/Не удалось прочитать обновление/);
  live.click("#refresh");await live.flush();assert.equal(live.document.getElementById("notice").hidden,true);
  live.click('a.skip');assert.equal(live.document.getElementById('main').getAttribute('tabindex'),'-1');
});

test("rapid refresh clicks share one pending snapshot and leave one event stream",async(t)=>{
  let delay=false,release;
  const pending=new Promise(resolve=>{release=resolve;});t.after(release);
  const app=mount(t,{respondSnapshot:()=>delay?pending:undefined});await app.ready();
  delay=true;
  const refresh=app.document.getElementById("refresh");
  refresh.click();refresh.click();
  const refreshRequests=app.requests.filter((url)=>url.pathname==="/api/snapshot");
  release();await app.flush();
  assert.equal(app.streams.filter((stream)=>!stream.closed).length,1,"only the new event stream should be open");
  assert.equal(refreshRequests.length,2,"one startup snapshot and one manual refresh");
});

test("restoring a cached page reconnects and restarts the display clock without applying an old refresh",async(t)=>{
  let delay=false,release;
  const pending=new Promise(resolve=>{release=resolve;});t.after(release);
  const app=mount(t,{respondSnapshot:()=>delay?pending:undefined});await app.ready();
  app.click('[data-ask="'+A+'"]');await app.flush();
  app.click("#pause");
  delay=true;app.click("#refresh");
  app.window.dispatchEvent(Object.assign(new app.window.Event("pagehide"),{persisted:true}));
  delay=false;
  app.window.dispatchEvent(Object.assign(new app.window.Event("pageshow"),{persisted:true}));
  await app.flush();
  assert.equal(app.streams.filter((stream)=>!stream.closed).length,1,"restored page should have an event stream");
  app.emit({...app.state,name:"Restored workflow"});
  release({ok:true,json:async()=>({...snapshot(),name:"Stale workflow"})});await app.flush();
  assert.equal(app.streams.filter((stream)=>!stream.closed).length,1,"obsolete refresh must not open another stream");
  assert.equal(app.document.getElementById("pause").getAttribute("aria-pressed"),"true");
  assert.equal(app.document.getElementById("run-name").textContent,"Panel test");
  app.click("#pause");
  assert.equal(app.document.getElementById("run-name").textContent,"Restored workflow");
  app.tick(60_000);
  assert.match(app.document.getElementById("agent-detail").textContent,/длительность 1 мин 9 с/);
});

test("large results are visibly clipped, pending questions stay read-only and denied clipboard access is explained",async(t)=>{
  const state=snapshot();state.result="deliverable-"+"x".repeat(21000);state.holes=[{name:"Continue",prompt:"Choose next step"}];state.questions=[{agent:"reader",question:"Choose threshold?"}];
  state.artifacts=[{id:"note",kind:"markdown",description:"A saved note"}];state.budget={cap:2000};
  const app=mount(t,{snapshot:state,copyError:true});await app.ready();
  assert.match(app.document.getElementById("result").textContent,/Сокращено для просмотра/);
  assert.match(app.document.getElementById("pending-actions").textContent,/Choose threshold/);
  assert.equal(app.document.getElementById("pending-actions").querySelector('input'),null);
  assert.match(app.document.getElementById('artifacts').textContent,/Путь не указан/);
  app.click('[data-ask="'+A+'"]');await app.flush();app.tick(4000000);
  assert.match(app.document.getElementById('agent-detail').textContent,/ч/);
  app.click('#copy-output');await app.flush();assert.match(app.document.getElementById('output-status').textContent,/скопируйте вручную/);
  const dead=structuredClone(state);dead.monitor.agents[0].state="errored";dead.monitor.agents[0].error="launch failed";dead.monitor.storageError="recording unavailable";dead.monitor.truncated=true;app.emit(dead);
  assert.match(app.document.getElementById('agent-detail').textContent,/launch failed/);
  assert.match(app.document.getElementById('monitor-note').textContent,/recording unavailable/);
});

test("reconciled cached answers do not display a growing duration or a live process",async(t)=>{
  const state=snapshot();Object.assign(state.monitor.agents[0],{state:"completed",history:"replayed",pid:undefined,endedAt:undefined});
  const app=mount(t,{snapshot:state});await app.ready();app.click('[data-ask="'+A+'"]');await app.flush();app.tick(60000);
  const detail=app.document.getElementById('agent-detail').textContent;
  assert.match(detail,/журнал/);assert.ok(!detail.includes('длительность'));assert.ok(!detail.includes('PID'));
});

test("legacy answers are labelled as historical and never acquire fake live timestamps",async(t)=>{
  const state=snapshot();state.readOnly=true;state.status="completed";state.monitor.owned=false;
  state.monitor.agents=state.monitor.agents.map(item=>({id:item.id,agent:item.agent,seq:item.seq,state:"completed",attempt:0,history:"saved_result"}));
  const app=mount(t,{snapshot:state,output:[{id:1,askId:A,agent:"reader",seq:1,attempt:0,kind:"result",text:"Saved answer",historical:true}]});
  await app.ready();app.click('[data-ask="'+A+'"]');await app.flush();
  assert.match(app.document.getElementById("monitor-note").textContent,/истори|сохран|только чтени/i);
  assert.match(app.document.getElementById("agent-detail").textContent,/истори|сохран/i);
  assert.ok(!app.document.getElementById("agent-detail").textContent.includes("PID"));
  assert.match(app.document.getElementById("output").textContent,/Saved answer/);
});

test("a run exposes portable Markdown and JSON downloads with public output opt-in", async (t) => {
  const app = mount(t);await app.ready();
  const links = Array.from(app.document.querySelectorAll("#run-exports a"), (item) => new URL(item.getAttribute("href"), "http://127.0.0.1"));
  assert.deepEqual(links.map((url) => url.searchParams.get("format")), ["markdown", "json"]);
  assert.ok(links.every((url) => url.pathname === "/api/export" && url.searchParams.get("run") === app.state.id && !url.searchParams.has("include_output")));
  const checkbox = app.document.getElementById("run-export-output");
  checkbox.checked = true;
  checkbox.dispatchEvent(new app.window.Event("change"));
  const optedIn = new URL(app.document.getElementById("run-export-json").getAttribute("href"), "http://127.0.0.1");
  assert.equal(optedIn.searchParams.get("include_output"), "true");
});

test("the completion card keeps the conclusion and displays run statistics", async (t) => {
  const state = snapshot();
  Object.assign(state, {
    status: "completed", result: { conclusion: "Completed review" }, durationMs: 65_000,
    phases: ["Work", "Next"], tokens: 123,
  });
  const app = mount(t, { snapshot: state });await app.ready();
  assert.equal(app.document.getElementById("result-preview").textContent, "Completed review");
  const values = new Map(Array.from(app.document.querySelectorAll("#completion-stats > div"), (row) => [
    row.querySelector("dt").textContent, row.querySelector("dd").textContent,
  ]));
  assert.deepEqual(Object.fromEntries(values), { "Длительность": "1 мин 5 с", "Токены": "123", "Агенты": "3", "Фазы": "2" });
});

test("structured reports show metrics and a safe table and download the complete CSV", async (t) => {
  const state = snapshot();
  state.reports = [{ tag: "review", item: {
    title: "Review scores",
    metrics: [{ label: "Time", value: 3, unit: "s" }],
    table: { columns: ["Agent", "Score"], rows: [["=2+2", 9], ['<img src=x>', 0]] },
  } }];
  const app = mount(t, { snapshot: state });await app.ready();
  const report = app.document.querySelector("#reports .report-entry");
  assert.match(report.textContent, /Review scores/);
  const metrics = report.querySelector(".report-metrics");
  assert.ok(metrics,"structured metrics should be visible");
  assert.match(metrics.textContent, /Time/);
  assert.match(metrics.textContent, /3 s/);
  assert.deepEqual(Array.from(report.querySelectorAll("th"), (cell) => cell.textContent), ["Agent", "Score"]);
  assert.deepEqual(Array.from(report.querySelectorAll("td"), (cell) => cell.textContent), ["=2+2", "9", "<img src=x>", "0"]);
  assert.equal(report.querySelector("img"), null);

  const download = t.mock.method(URL, "createObjectURL");
  app.click("#reports button[data-export-csv]");
  const blob = download.mock.calls[0].arguments[0];
  assert.match(blob.type, /^text\/csv/);
  assert.equal(await blob.text(), `"Agent","Score"\r\n"'=2+2","9"\r\n"<img src=x>","0"\r\n`);
});

test("project history paginates without changing the active run and lineage opens a private link", async (t) => {
  const first = { id: "wf-prior-00000000", name: "Prior run", status: "superseded", createdAt: "2026-12-03T00:00:00Z" };
  const last = { id: "wf-follow-00000000", name: "Next run", status: "awaiting_confirmation", createdAt: "2026-12-04T00:00:00Z" };
  const state = snapshot();
  state.lineage = { predecessor: first, successor: last };
  const app = mount(t, { snapshot: state, history: (url) => url.searchParams.has("after")
    ? { runs: [first], nextCursor: null }
    : { runs: [last], nextCursor: last.id } });
  await app.ready();
  const successor = app.document.getElementById("run-successor");
  assert.ok(successor && !successor.hidden, "a same-project successor needs a link");
  const url = new URL(successor.getAttribute("href"), "http://127.0.0.1");
  const params = new URLSearchParams(url.hash.slice(1));
  assert.equal(params.get("run"), last.id);
  assert.equal(params.get("token"), new URLSearchParams(app.location.hash.slice(1)).get("token"));

  app.click('nav a[href="#history-section"]');await app.flush();
  assert.match(app.document.getElementById("history-runs").textContent, /Next run/);
  assert.equal(app.requests.filter((req) => req.pathname === "/api/history").length, 1);
  app.click("#history-more");await app.flush();
  assert.match(app.document.getElementById("history-runs").textContent, /Prior run/);
  assert.match(app.document.getElementById("history-runs").textContent, /Next run/);
  assert.equal(app.document.getElementById("history-status").getAttribute("role"), "status");
  assert.match(app.document.getElementById("history-status").textContent, /2/);
  assert.equal(app.document.getElementById("run-id").textContent, state.id);
});

test("refresh and reopening History both fetch runs created after it opened", async (t) => {
  const state = snapshot();
  const runs = [state];
  const app = mount(t, { snapshot: state, history: () => ({ runs, nextCursor: null }) });
  const history = app.document.getElementById("history-runs");
  const historyLink = 'nav a[href="#history-section"]';
  await app.ready();
  app.click(historyLink);
  await app.flush();
  assert.equal(history.querySelectorAll("a").length, 1);

  const second = { ...state, id: "wf-second-00000000", name: "Second run" };
  runs.unshift(second);
  app.click("#refresh");
  await app.flush();
  const link = history.querySelector("a");
  assert.equal(link.textContent, second.name);
  assert.equal(new URLSearchParams(link.getAttribute("href").split("#")[1]).get("run"), second.id);
  assert.equal(app.document.getElementById("run-id").textContent, state.id);

  runs.unshift({ ...state, id: "wf-third-00000000", name: "Third run" });
  app.click(historyLink);
  await app.flush();
  assert.equal(history.querySelector("a").textContent, "Third run");
});

test("the viewer shows a read-only patch verdict, outcome and reconciliation advice", async t => {
  const state = { ...snapshot(), status: "completed", execution: "idle" };
  const app = mount(t, { snapshot: state });
  await app.ready();
  const info = app.document.getElementById("integration");
  assert.equal(info.hidden, true);
  for (const [status, message] of Object.entries({
    approved: /одобрен.*подтверждени/i, rejected: /отклон/i, blocked: /област/i, conflict: /конфликт/i,
    applied: /применён/i, unknown: /сверьте.*не повторяйте/i, empty: /нет изменений/i,
  })) {
    app.emit({ ...state, integration: { status, files: ["one"], digest: "a".repeat(64) } });
    assert.equal(info.hidden, false);
    assert.match(info.textContent, message);
    assert.match(info.textContent, /aaaaaaaaaaaa/);
    assert.equal(info.querySelector("button, a"), null);
  }
});

test("the viewer differentiates another live MCP from interruption and offers a read-only recovery handoff", async (t) => {
  const state = snapshot();
  state.monitor.owned = false;
  state.execution = "other_session";
  const app = mount(t, { snapshot: state });await app.ready();
  const status = app.document.getElementById("execution-label");
  assert.ok(status, "the viewer exposes the ownership state");
  assert.match(status.textContent, /другой MCP/);
  const copy = app.document.getElementById("run-action-copy");
  assert.equal(copy.hidden, true);

  const interrupted = { ...state, execution: "interrupted" };
  app.emit(interrupted);
  assert.match(status.textContent, /Прерван/);
  assert.equal(copy.hidden, false);
  app.click("#run-action-copy");await app.flush();
  assert.match(app.copied.at(-1), /workflow_resume/);
  assert.ok(app.copied.at(-1).includes(state.id));
  assert.ok(!app.copied.at(-1).includes(new URLSearchParams(app.location.hash.slice(1)).get("token")));
  app.emit(interrupted);
  assert.match(app.document.getElementById("run-action-feedback").textContent, /Скопировано/);
  app.streams.at(-1).onerror();
  assert.match(status.textContent, /Нет подтверждения/);
  assert.equal(copy.hidden, true);
});

test("ask and phase detail links retain the selected request across live updates", async (t) => {
  const hash = "#run=wf-panel-00000000&token=" + "0".repeat(64) + "&ask=" + B;
  const app = mount(t, { locationHash: hash });await app.ready();
  assert.match(app.document.getElementById("output-title").textContent, /checker/);
  assert.match(app.document.getElementById("output").textContent, /checker final answer/);
  const fragment = (id) => new URLSearchParams(new URL(app.document.getElementById(id).getAttribute("href"), "http://127.0.0.1").hash.slice(1));
  assert.equal(fragment("ask-permalink").get("ask"), B);
  assert.equal(fragment("agent-permalink").get("agent"), "checker");
  assert.equal(fragment("agent-phase-link").get("phase"), "Work");
  assert.equal(fragment("agent-phase-link").get("ask"), B);
  const next = structuredClone(app.state);
  next.phaseGraph.nodes[0].state = "settled";
  next.monitor.agents[1].attempt = 2;
  app.emit(next);await app.flush();
  assert.equal(app.document.querySelector('[data-ask="'+B+'"]').getAttribute("aria-pressed"), "true");
  assert.equal(fragment("ask-permalink").get("ask"), B);
  assert.match(app.document.getElementById("output").textContent, /checker final answer/);
});

test("phase and agent detail links open the requested scope and expose accessible search counts", async (t) => {
  const hash = "#run=wf-panel-00000000&token=" + "0".repeat(64) + "&phase=Work&agent=checker";
  const app = mount(t, { locationHash: hash });await app.flush();
  await waitFor(() => app.streams.length === 1);
  assert.equal(app.document.querySelector('[data-phase="Work"]').classList.contains("selected"), true);
  assert.deepEqual(Array.from(app.document.querySelectorAll("#agents [data-ask]"), (item) => item.dataset.ask), [B]);
  const count = app.document.getElementById("agent-visibility");
  assert.equal(count.getAttribute("role"), "status");
  assert.match(count.textContent, /1 из 3/);
  const phaseLink = new URL(app.document.getElementById("phase-permalink").getAttribute("href"), "http://127.0.0.1");
  assert.equal(new URLSearchParams(phaseLink.hash.slice(1)).get("phase"), "Work");
  app.input("#output-search", "missing text");
  const output = app.document.getElementById("output-status");
  assert.equal(output.getAttribute("role"), "status");
  assert.match(output.textContent, /0 из 1/);
});

test("the saved catalog validates typed arguments and copies the selected revision for approval", async (t) => {
  const template = { name: "review", scope: "project", id: "saved-project-id", revision: 3, description: "Review work", script: "return args.target;", args: {
    target: { type: "string", required: true, description: "Target" },
    depth: { type: "number", default: 4, description: "Depth" },
    verify: { type: "boolean", default: false, description: "Verify" },
    settings: { type: "json", default: { strict: true }, description: "Settings" },
  } };
  const other = { ...template, scope: "global", id: "saved-global-id", revision: 1 };
  const app = mount(t, { saved: (url) => url.searchParams.has("name") ? { workflow: template } : { workflows: [template, other] } });
  await app.ready();
  app.click('nav a[href="#saved-section"]');await app.flush();
  assert.equal(app.document.querySelectorAll("#saved-runs button").length, 2);
  app.click('#saved-runs [data-saved-scope="project"]');await app.flush();
  const request = app.requests.at(-1);
  assert.equal(request.searchParams.get("id"), template.id);
  assert.equal(request.searchParams.get("revision"), "3");
  const form = app.document.getElementById("saved-form");
  assert.equal(form.querySelector('[name="depth"]').value, "4");
  const submit = () => form.dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
  submit();await app.flush();
  assert.equal(app.copied.length, 0);
  assert.equal(form.querySelector('[name="target"]').getAttribute("aria-invalid"), "true");
  form.querySelector('[name="target"]').value = "changes";
  form.querySelector('[name="settings"]').value = "{bad";
  submit();await app.flush();
  assert.equal(app.copied.length, 0);
  assert.equal(form.querySelector('[name="settings"]').getAttribute("aria-invalid"), "true");
  form.querySelector('[name="settings"]').value = '{"strict":false}';
  submit();await app.flush();
  const copied = app.copied.at(-1);
  assert.match(copied, /workflow_create/);
  const payload = JSON.parse(copied.split("\n\n").at(-1));
  assert.deepEqual(payload, { workspace: app.state.workspace, saved: {
    name: "review", scope: "project", expected_id: "saved-project-id", expected_revision: 3,
    args: { target: "changes", depth: 4, verify: false, settings: { strict: false } },
  } });
  assert.ok(!copied.includes(new URLSearchParams(app.location.hash.slice(1)).get("token")));
});

test("save-as-is and refine handoffs name the same completed run and leave writes in Codex", async (t) => {
  const state = { ...snapshot(), status: "completed", result: "done" };
  const app = mount(t, {snapshot:state});await app.ready();
  app.click("#save-run-as-is");await app.flush();
  assert.match(app.copied.at(-1), /workflow_save/);
  assert.deepEqual(JSON.parse(app.copied.at(-1).split("\n\n").at(-1)), { run_id: state.id, preview: true });
  app.click("#refine-run-template");await app.flush();
  assert.match(app.copied.at(-1), /параметр/);
  assert.deepEqual(JSON.parse(app.copied.at(-1).split("\n\n").at(-1)), { run_id: state.id, preview: true });
  assert.ok(app.requests.every((url) => ["/api/snapshot", "/api/output"].includes(url.pathname)));
});

test("phase detail lists only the selected phase visits and distinguishes history", async (t) => {
  const state = snapshot();
  state.phaseInstances = [
    { id: "phase-1", name: "Work", seq: 0, historical: true },
    { id: "phase-4", name: "Work", seq: 0, historical: false },
    { id: "phase-5", name: "Next", seq: 1, historical: false },
  ];
  const app = mount(t, { snapshot: state });await app.ready();
  app.click('[data-phase="Work"]');await app.flush();
  const visits = Array.from(app.document.querySelectorAll("#phase-instances li"), (item) => item.textContent);
  assert.equal(visits.length, 2);
  assert.match(visits[0], /Из истории/);
  assert.match(visits[1], /Последняя попытка/);
  app.click('[data-phase="Next"]');
  assert.equal(app.document.querySelectorAll("#phase-instances li").length, 1);
});
