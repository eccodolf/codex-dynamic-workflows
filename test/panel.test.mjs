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
    assert.equal(url.pathname,"/api/output","the panel must not create execution or file-serving requests");
    if(options.respond){const response=await options.respond(url);if(response)return response;}
    const after=Number(url.searchParams.get("after")??0),ask=url.searchParams.get("ask"),limit=Number(url.searchParams.get("limit")??200);
    const matches=output.filter(event=>event.id>after&&(!ask||event.askId===ask)),events=matches.slice(0,limit),hasMore=matches.length>events.length;
    return {ok:true,json:async()=>({events:structuredClone(events),nextCursor:hasMore?events.at(-1).id:Math.max(0,...output.map(event=>event.id)),lastCursor:Math.max(0,...output.map(event=>event.id)),hasMore,truncated:options.truncated??false,retainedFrom:options.truncated?3:1})};
  };
  window.HTMLElement.prototype.scrollIntoView ??= function(){};
  const location={hash:options.locationHash??"#run=wf-panel-00000000&token="+"0".repeat(64)};
  const environment={window,document,location,navigator:{clipboard:{writeText:async(value)=>{if(options.copyError)throw new Error("Clipboard denied");copied.push(value);}}},fetch,EventSource:Stream,URLSearchParams,URL,Intl,Date:Clock,AbortSignal,TextEncoder,console,setTimeout,clearTimeout,setInterval:(fn)=>{const id=++timerId;intervals.set(id,fn);return id;},clearInterval:(id)=>intervals.delete(id)};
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
  state.artifacts=[{id:"report",title:"Final report",kind:"file",path:"C:\\project\\report.html",primary:true,version:1}];
  const app=mount(t,{snapshot:state});await app.ready();
  assert.match(app.document.getElementById("result").textContent,/Workflow complete/);
  assert.match(app.document.getElementById("reports").textContent,/onerror/);
  assert.match(app.document.getElementById("artifacts").textContent,/report\.html/);
  assert.equal(app.document.getElementById("reports").querySelector("img"),null);
  assert.equal(app.document.getElementById("artifacts").querySelector("a"),null);
  assert.equal(app.window.__unsafe,undefined);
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
    {id:"bars",title:"Bars",mode:"static",type:"bar",xLabel:"Round",yLabel:"Value",points:Array.from({length:205},(_,i)=>({label:"round-"+i,value:i}))},
    {id:"empty",title:"Empty",mode:"stream",type:"line",points:[]},
  ];
  const app=mount(t,{snapshot:state});await app.ready();
  const line=app.document.querySelector('[data-chart="line"]');
  assert.equal(line.querySelector('.series').getAttribute("points"),"58,185 648,25");
  assert.equal(line.querySelectorAll("tbody tr").length,2);assert.match(line.textContent,/некорректных записей: 2/);
  assert.equal(line.querySelector("script"),null);
  const bars=app.document.querySelector('[data-chart="bars"]');assert.equal(bars.querySelectorAll('.bar').length,200);
  assert.equal(bars.querySelector('.bar title').textContent,"round-5: 5");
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
