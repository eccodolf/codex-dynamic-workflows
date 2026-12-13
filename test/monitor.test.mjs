import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { Engine } from "../dist/engine.js";
import { WorkflowViewer } from "../dist/viewer.js";
import { ActivityStore, askActivityId } from "../dist/activity.js";
import { waitFor, workflowFixture } from "./helpers.mjs";

const STUB = String.raw`
import * as fs from "node:fs";
const args=process.argv.slice(2);
if(args.includes("--version")){console.log("codex-cli 0.173.0");}else{
const prompt=fs.readFileSync(0,"utf8"),out=args[args.indexOf("-o")+1];
const emit=(event)=>process.stdout.write(JSON.stringify(event)+"\n");
const sleep=(ms)=>new Promise(resolve=>setTimeout(resolve,ms));
emit({type:"thread.started",thread_id:"monitor-session"});emit({type:"turn.started"});
emit({type:"item.completed",item:{id:"hidden",type:"reasoning",text:"PRIVATE_REASONING_MUST_NOT_LEAK"}});
emit({type:"item.completed",item:{id:"msg",type:"agent_message",text:"Public progress before completion"}});
emit({type:"item.started",item:{id:"cmd",type:"command_execution",command:"node --version",status:"in_progress"}});
emit({type:"item.updated",item:{id:"cmd",type:"command_execution",command:"node --version",aggregated_output:"public command output\n",status:"in_progress"}});
process.stderr.write("public diagnostic\n");
if(prompt.includes("FLOOD"))for(let i=0;i<2200;i++)emit({type:"item.completed",item:{id:"m"+i,type:"agent_message",text:"public line "+i+" "+"x".repeat(2000)}});
else if(prompt.includes("CHATTER")){for(let i=0;i<6;i++){await sleep(100);emit({type:"item.completed",item:{id:"progress-"+i,type:"agent_message",text:"streamed public update "+i}});}await sleep(600);}
else await sleep(prompt.includes("SLOW")?900:450);
emit({type:"item.completed",item:{id:"cmd",type:"command_execution",command:"node --version",aggregated_output:"public command output\n",status:"completed",exit_code:0}});
let reply="monitor final result";
if(prompt.includes("ESCALATE"))reply=JSON.stringify({escalate:true,question:"Choose a threshold?"});
else if(prompt.includes("Reply with ONLY valid JSON"))reply=prompt.includes("BADJSON")&&!prompt.includes("Reply again")?"not JSON":JSON.stringify({approved:true});
emit({type:"turn.completed",usage:{input_tokens:40,cached_input_tokens:10,output_tokens:2}});
fs.writeFileSync(out,reply);
if(prompt.includes("FAIL_EXIT"))process.exitCode=2;
}
`;

function fixture(t) {
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),"wf-monitor-"));
  const file=path.join(ws,"fixture.mjs");fs.writeFileSync(file,STUB);
  const old=process.env.CODEX_BIN;process.env.CODEX_BIN=file;
  const engine=new Engine(ws);
  t.after(async()=>{
    for(const run of engine.runs.values())if(!run.readOnly)run.stop("test cleanup");
    if(old===undefined)delete process.env.CODEX_BIN;else process.env.CODEX_BIN=old;
    await new Promise(resolve=>setTimeout(resolve,100));
    fs.rmSync(ws,{recursive:true,force:true,maxRetries:5,retryDelay:200});
  });
  return {ws,engine};
}
function prepared(engine,script,extra={}){
  const run=engine.createRun({name:"monitor",script: workflowFixture(script),...extra});
  assert.ok(run.snapshot().monitor,"every run needs an automatic monitor without declaring charts");
  return run;
}
const entries=(run)=>run.snapshot().monitor.agents;

test("monitor shows queued asks, observed processes and real output before the final response",async(t)=>{
  const {engine}=fixture(t);
  const run=prepared(engine,`const a=future(async()=>{phase("First");return await agent("one").ask("LIVE SLOW");});const b=future(async()=>{phase("Second");return await agent("two").ask("LIVE SLOW");});return await Promise.all([a,b]);`,{maxConcurrency:1});
  const done=run.startExecution();
  await waitFor(()=>entries(run).some(item=>item.state==="running")&&entries(run).some(item=>item.state==="queued"));
  const one=entries(run).find(item=>item.agent==="one"),two=entries(run).find(item=>item.agent==="two");
  assert.equal(one.phase,"First");assert.equal(two.phase,"Second");
  assert.ok(one.pid>0);assert.equal(one.cliVersion,"0.173.0");assert.equal(one.tokens,undefined);
  await waitFor(()=>run.agentOutput().events.some(event=>event.text.includes("Public progress before completion")));
  assert.equal(run.journal.all().some(entry=>entry.k==="ask"),false,"output must arrive before the settled journal ask");
  assert.ok(one.startedAt);assert.ok(entries(run)[0].lastEventAt);
  assert.equal(run.snapshot().dashboards.length,0);
  assert.equal(run.snapshot().monitor.owned,true);
  await done;
  assert.equal(run.meta.status,"completed");assert.ok(entries(run).every(item=>item.state==="completed"));
  assert.ok(entries(run).every(item=>item.tokens===42&&item.cachedTokens===10));
  const output=run.agentOutput({askId:one.id,limit:500});
  assert.ok(output.events.every(event=>event.askId===one.id));
  for(const kind of ["message","command","stdout","stderr","result"])assert.ok(output.events.some(event=>event.kind===kind),kind);
  assert.ok(!JSON.stringify(output).includes("PRIVATE_REASONING_MUST_NOT_LEAK"));
  assert.ok(!JSON.stringify(run.snapshot()).includes("Public progress before completion"),"snapshots stay compact; output has its own endpoint");
});

test("CLI output updates the viewer without waking the workflow controller for every output event",async(t)=>{
  const {engine}=fixture(t),run=prepared(engine,'return await agent("chatty").ask("CHATTER");');
  const done=run.startExecution();
  await waitFor(()=>run.agentOutput().events.some(event=>event.kind==="message"));
  let controlChanges=0,activityChanges=0;
  const control=()=>{controlChanges++;},activity=()=>{activityChanges++;};
  run.events.on("change",control);run.events.on("activity",activity);
  await waitFor(()=>run.agentOutput().events.some(event=>event.text.includes("streamed public update 1")));
  run.events.off("change",control);run.events.off("activity",activity);
  assert.equal(controlChanges,0,"streaming output must not flood workflow_wait snapshots");
  assert.ok(activityChanges>0,"the viewer needs separate live output notifications");
  await done;
});

test("viewer SSE advertises live output cursors without embedding the console history",async(t)=>{
  const {engine}=fixture(t),run=prepared(engine,'return await agent("stream").ask("CHATTER");');
  const viewer=new WorkflowViewer(engine),link=new URL(await viewer.open(run.id));
  t.after(()=>viewer.close());
  const query=link.hash.slice(1),controller=new AbortController();
  const response=await fetch(new URL("/events?"+query,link),{signal:controller.signal});
  const reader=response.body.getReader(),decoder=new TextDecoder();let buffered="";
  const next=async()=>{for(;;){const end=buffered.indexOf("\n\n");if(end>=0){const frame=buffered.slice(0,end);buffered=buffered.slice(end+2);const data=frame.split("\n").find(line=>line.startsWith("data: "));if(data)return JSON.parse(data.slice(6));}else{const part=await reader.read();assert.equal(part.done,false);buffered+=decoder.decode(part.value,{stream:true});}}};
  assert.equal((await next()).monitor.agents.length,0);
  const done=run.startExecution();
  try{
    const record=await waitFor(()=>run.agentOutput().events.find(event=>event.text.includes("streamed public update 1")));
    let snapshot;do{snapshot=await next();}while(snapshot.monitor.outputCursor<record.id);
    assert.equal(snapshot.status,"running");assert.ok(!JSON.stringify(snapshot).includes("streamed public update"));
    const output=await (await fetch(new URL("/api/output?"+query,link))).json();
    assert.ok(output.events.some(event=>event.text.includes("streamed public update 1")));
  }finally{controller.abort();await reader.cancel().catch(()=>undefined);}
  await waitFor(()=>run.events.listenerCount("change")===0&&run.events.listenerCount("activity")===0);
  await done;
});

test("historical activity and output survive reload, while another process's active record is unconfirmed",async(t)=>{
  const {engine,ws}=fixture(t),run=prepared(engine,'return await agent("worker").ask("LIVE SLOW");');
  const done=run.startExecution();
  await waitFor(()=>entries(run)[0]?.state==="running"&&run.agentOutput().events.some(event=>event.kind==="message"));
  const observer=new Engine(ws).getRun(run.id).snapshot().monitor;
  assert.equal(observer.owned,false);assert.equal(observer.agents[0].state,"unknown");
  assert.equal(observer.agents[0].lastKnownState,"running");
  await done;
  const restored=new Engine(ws).getRun(run.id);
  assert.equal(restored.snapshot().monitor.agents[0].state,"completed");
  assert.equal(restored.snapshot().result,"monitor final result");
  assert.ok(restored.agentOutput().events.some(event=>event.kind==="result"&&event.text.includes("monitor final result")));
});

test("resume reconciles a journaled answer whose completion telemetry was interrupted",async(t)=>{
  const {engine,ws}=fixture(t),run=prepared(engine,'const first=await agent("settled").ask("cached");const second=await agent("later").ask("LIVE SLOW");return {first,second};');
  const key='a|settled|1|'+createHash('sha256').update(JSON.stringify(["cached","","",""])).digest('hex');
  run.journal.append({k:"ask",key,agent:"settled",seq:1,prompt:"cached",result:"cached answer"});
  run.meta.status="running";run.saveMeta();run.journal.close();
  fs.writeFileSync(path.join(run.dir,"activity.json"),JSON.stringify({version:1,cursor:0,agents:[{id:askActivityId(key),agent:"settled",seq:1,state:"running",attempt:1,pid:54321,history:"live"}]}));
  const resumed=new Engine(ws).getRun(run.id);engine.runs.set(run.id,resumed);resumed.resume();
  await waitFor(()=>entries(resumed).some(item=>item.agent==="later"&&item.state==="running"));
  const old=entries(resumed).find(item=>item.agent==="settled");
  assert.equal(old.state,"completed");assert.equal(old.pid,undefined);assert.equal(old.history,"replayed");
  await waitFor(()=>resumed.meta.status==="completed");
  assert.equal(resumed.snapshot().result.first,"cached answer");assert.equal(resumed.replayedAsks,1);
});

test("escalations are waiting for an answer, not pretending that a Codex process is still running",async(t)=>{
  const {engine}=fixture(t),run=prepared(engine,'return await agent("questioner").ask("ESCALATE");');
  const done=run.startExecution();
  await waitFor(()=>run.questionsPending.size===1);
  assert.equal(entries(run)[0].state,"waiting_question");assert.equal(entries(run)[0].pid,undefined);
  run.answerQuestion([...run.questionsPending.keys()][0],"94");
  await done;assert.equal(entries(run)[0].state,"completed");assert.equal(run.snapshot().result,"94");
});

test("a corrective turn belongs to the same ask and records its real attempts",async(t)=>{
  const {engine}=fixture(t),run=prepared(engine,'interface Verdict { approved:boolean } return await agent("judge").ask<Verdict>("BADJSON");');
  await run.startExecution();
  assert.equal(run.meta.status,"completed",JSON.stringify(run.snapshot().error));
  assert.equal(entries(run).length,1);assert.equal(entries(run)[0].attempt,2);
  const output=run.agentOutput({limit:500});
  assert.ok(output.events.some(event=>event.attempt===1));assert.ok(output.events.some(event=>event.attempt===2));
  assert.ok(output.events.some(event=>event.kind==="lifecycle"&&/retry/i.test(event.text)));
});

test("concurrent asks on one handle keep their captured sequence and stopped work cannot overwrite a resumed attempt",async(t)=>{
  const {engine}=fixture(t),run=prepared(engine,'const a=agent("shared");return await Promise.all([a.ask("LIVE SLOW"),a.ask("LIVE")]);');
  await run.startExecution();
  assert.deepEqual(run.journal.all().filter(entry=>entry.k==="ask").map(entry=>entry.seq).sort(),[1,2]);
  assert.deepEqual(entries(run).map(item=>item.seq).sort(),[1,2]);
  const stopping=prepared(engine,'return await agent("slow").ask("LIVE SLOW");',{sandbox:"read-only"});
  const abandoned=stopping.startExecution();await waitFor(()=>entries(stopping)[0]?.state==="running");
  stopping.stop("user");await abandoned;
  assert.equal(entries(stopping)[0].state,"stopped");
  stopping.resume();await waitFor(()=>stopping.meta.status==="completed");
  assert.equal(entries(stopping)[0].state,"completed");assert.ok(entries(stopping)[0].attempt>=2);
});

test("monitor persistence errors do not fail work, and a failed CLI exit is visible as an error",async(t)=>{
  const {engine}=fixture(t),run=prepared(engine,'return await agent("writer").ask("LIVE");');
  fs.mkdirSync(path.join(run.dir,"activity.json"));fs.mkdirSync(path.join(run.dir,"agent-output.jsonl"));
  await run.startExecution();assert.equal(run.meta.status,"completed",JSON.stringify(run.snapshot().error));
  assert.ok(run.snapshot().monitor.storageError);
  const bad=prepared(engine,'return await agent("broken").ask("FAIL_EXIT");');
  await bad.startExecution();assert.equal(bad.meta.status,"errored");assert.equal(entries(bad)[0].state,"errored");
  assert.match(entries(bad)[0].error,/exit|code|failed/i);
  assert.equal(bad.snapshot().monitor.attempts[0].state, "errored");
  assert.equal(bad.snapshot().usageBreakdown.tokens, 42);
  assert.equal(bad.progress().usage, 42);
});

test("unphased failures and settled answers share a single usage group", t => {
  const { engine } = fixture(t), run = prepared(engine, "return 1;");
  run.journal.append({ k: "usage", askId: "failed", attempt: 1, tokens: 3 });
  run.journal.append({ k: "usage", askId: askActivityId("done"), attempt: 1, tokens: 4 });
  run.journal.append({ k: "ask", key: "done", agent: "worker", phase: "", seq: 1, prompt: "?", result: "!", tokens: 4 });
  run.journal.append({ k: "ask", key: "legacy", agent: "old", phase: "", seq: 1, prompt: "?", result: "!", tokens: 1 });
  assert.deepEqual(run.snapshot().usageBreakdown.byPhase, [{ phase: undefined, tokens: 8 }]);
});

test("journal usage survives a stale activity file and an older ask without timing", t => {
  const { engine, ws } = fixture(t), run = prepared(engine, "return 1;");
  const identity = { askId: "active", executionId: "exec", attempt: 1 };
  run.journal.append({ k: "usage", ...identity, tokens: 10, cachedTokens: 2 });
  run.journal.append({ k: "usage", askId: askActivityId("old"), attempt: 1, tokens: 4 });
  run.journal.append({ k: "ask", key: "old", phase: "Old", model: "fixture-model", agent: "old",
    seq: 1, prompt: "?", result: "!", tokens: 4 });
  fs.writeFileSync(path.join(run.dir, "activity.json"), JSON.stringify({
    version: 1, agents: [], attempts: [{ ...identity, state: "running", tokens: 3 }],
  }));
  run.journal.close();
  engine.runs.delete(run.id);
  const { monitor, usageBreakdown } = new Engine(ws).getRun(run.id).snapshot();
  assert.equal(usageBreakdown.tokens, 14);
  assert.equal(usageBreakdown.byPhase.find(r => r.phase === "Old")?.tokens, 4);
  assert.equal(usageBreakdown.byModel.find(r => r.model === "fixture-model")?.tokens, 4);
  assert.equal(monitor.attempts.length, 1);
  assert.equal(monitor.attempts[0].tokens, 10);
  assert.equal(monitor.attempts[0].cachedTokens, 2);
  assert.equal(monitor.attempts[0].endMs, undefined);
});

test("usage groups include discarded cards and merge partial cumulative events per execution", t => {
  const { engine, ws } = fixture(t), run = prepared(engine, "return 1;");
  const usage = { k: "usage", executionId: "one", askId: "discarded", attempt: 1, phase: "Edit", visitId: "a", model: "first" };
  run.journal.append({ ...usage, tokens: 10, cachedTokens: 5 });
  run.journal.append({ ...usage, tokens: 10 });
  run.journal.append({ ...usage, cachedTokens: 4 });
  run.journal.append({ ...usage, executionId: "two", visitId: "b", model: "second", tokens: 12, cachedTokens: 3 });
  run.journal.append({ k: "ask", key: "old", agent: "legacy", seq: 1, prompt: "?", result: "!", tokens: 2 });
  fs.writeFileSync(path.join(run.dir, "activity.json"), JSON.stringify({ version: 1, agents: [], agentsDiscarded: 1 }));
  run.journal.close();
  engine.runs.delete(run.id);
  const restored = new Engine(ws).getRun(run.id);
  const { monitor, usageBreakdown, tokens, cachedTokens } = restored.snapshot();
  assert.equal(monitor.truncated, true);
  assert.deepEqual(monitor.attempts, []);
  assert.equal(restored.progress().usage, 24);
  assert.equal(tokens, 24);
  assert.equal(cachedTokens, 8);
  assert.equal(usageBreakdown.tokens, tokens);
  assert.equal(usageBreakdown.cachedTokens, cachedTokens);
  for (const rows of [usageBreakdown.byPhase, usageBreakdown.byModel, usageBreakdown.byVisit]) {
    assert.equal(rows.reduce((sum, row) => sum + row.tokens, 0), tokens);
    assert.equal(rows.reduce((sum, row) => sum + (row.cachedTokens ?? 0), 0), cachedTokens);
  }
  assert.equal(usageBreakdown.byPhase.find(r => r.phase === "Edit").tokens, 22);
  assert.equal(usageBreakdown.byModel.find(r => r.model === "second").tokens, 12);
  assert.equal(usageBreakdown.byVisit.find(r => r.visitId === "a").cachedTokens, 5);
  assert.equal(usageBreakdown.byVisit.find(r => !r.visitId).cachedTokens, undefined);
});

test("reloading after the last card was evicted preserves the attempt and counts the ask once", t => {
  const { engine } = fixture(t), run = prepared(engine, "return 1;");
  const store = new ActivityStore(run.dir), id = askActivityId("large");
  store.queue({ id, agent: "worker", seq: 1, phase: "Я".repeat(530000) });
  store.beginAttempt(id, "1");
  store.complete(id, "answer");
  run.journal.append({ k: "ask", key: "large", agent: "worker", seq: 1, prompt: "?", result: "answer", tokens: 10 });
  run.journal.close();
  engine.runs.delete(run.id);
  const restored = engine.getRun(run.id), { monitor } = restored.snapshot();
  assert.equal(restored.progress().total, 1);
  assert.equal(restored.progress().usage, 10);
  assert.equal(monitor.agentsDiscarded, 1);
  assert.deepEqual(monitor.agents, []);
  assert.equal(monitor.attempts[0].askId, id);
});

test("reloading a bounded modern monitor does not replace retained live history with legacy saved answers",(t)=>{
  const {engine}=fixture(t),run=prepared(engine,"return 1;"),cards=[];
  for(let i=0;i<501;i++){
    const key="completed-key-"+i;
    run.journal.append({k:"ask",key,agent:"worker-"+i,seq:1,prompt:"task",result:"answer"});
    if(i>0)cards.push({id:askActivityId(key),agent:"worker-"+i,seq:1,state:"completed",attempt:1,history:"live"});
  }
  fs.writeFileSync(path.join(run.dir,"activity.json"),JSON.stringify({version:1,cursor:0,agents:cards,agentsDiscarded:1}));
  run.journal.close();engine.runs.delete(run.id);
  const restored=engine.getRun(run.id).snapshot().monitor;
  assert.equal(restored.agents.length,500);
  assert.ok(restored.agents.every(item=>item.history==="live"));
  assert.equal(restored.agentsDiscarded,1);
});

test("output history is bounded, cursor-paginated and honestly marks discarded history",async(t)=>{
  const {engine}=fixture(t),run=prepared(engine,'return await agent("verbose").ask("FLOOD");');
  await run.startExecution();assert.equal(run.meta.status,"completed");
  const first=run.agentOutput({limit:2});assert.equal(first.events.length,2);assert.equal(first.truncated,true);assert.equal(first.hasMore,true);
  const next=run.agentOutput({after:first.nextCursor,limit:2});
  assert.ok(next.events.every(event=>event.id>first.nextCursor));
  assert.ok(fs.statSync(path.join(run.dir,"agent-output.jsonl")).size<=4*1024*1024);
  assert.ok(run.snapshot().monitor.retainedFrom>1);
  const reloaded=new Engine(run.meta.workspace).getRun(run.id).agentOutput({limit:500});
  assert.equal(reloaded.truncated,true);assert.ok(reloaded.events.length<=500);
});
