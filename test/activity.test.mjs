import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ActivityStore } from "../dist/activity.js";

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"wf-activity-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200}));
  return dir;
}
const request={id:"ask-"+"a".repeat(24),agent:"worker",seq:1,phase:"Work"};

test("process exit ends work before a question, and unobserved timestamps stay unknown", t => {
  const dir = fixture(t), store = new ActivityStore(dir);
  store.beginExecution("first", new Date(Date.now() - 1500).toISOString());
  store.queue(request);
  const first = store.beginAttempt(request.id, "1");
  store.transition(request.id, "running", "started");
  store.processExited(request.id, first);
  store.transition(request.id, "waiting_question", "waiting");
  const [question] = store.snapshot(true).attempts;
  assert.ok(question.queuedMs >= 1500);
  assert.ok(question.endMs >= question.startMs);
  store.beginExecution("second", new Date().toISOString());
  store.queue(request);
  store.beginAttempt(request.id, "1");
  const [old, current] = new ActivityStore(dir, true).snapshot(false).attempts;
  assert.equal(old.endMs, question.endMs);
  assert.equal(current.executionId, "second");
  assert.equal(current.startMs, undefined);
  assert.equal(current.endMs, undefined);
  assert.equal(current.state, "unknown");
});

test("usage stays unknown until observed, counts each attempt once and rejects stale attempt output",(t)=>{
  const dir=fixture(t),store=new ActivityStore(dir);
  store.queue(request);assert.equal(store.snapshot(true).agents[0].tokens,undefined);
  const first=store.beginAttempt(request.id,"0.173.0");
  store.transition(request.id,"running","started",{pid:123});
  const usage={kind:"usage",text:"usage",tokens:42,cachedTokens:10};
  store.observe(request.id,first,usage);store.observe(request.id,first,usage);
  assert.equal(store.snapshot(true).agents[0].tokens,42);
  store.transition(request.id, "retrying", "timeout");
  const second=store.beginAttempt(request.id,"0.173.0");
  store.transition(request.id,"running","started",{pid:456});
  store.processExited(request.id,first);
  assert.equal(store.snapshot(true).agents[0].pid,456);
  const [timedOut, retry] = new ActivityStore(dir, true).snapshot(false).attempts;
  assert.ok(timedOut.endMs >= timedOut.startMs);
  assert.equal(retry.endMs, undefined);
  store.observe(request.id,first,{kind:"message",text:"late old attempt"});
  store.observe(request.id,second,usage);
  assert.equal(store.snapshot(true).agents[0].tokens,84);
  assert.equal(store.snapshot(true).agents[0].cachedTokens,20);
  assert.ok(!JSON.stringify(store.output()).includes("late old attempt"));
  const copy=store.snapshot(true);copy.agents[0].state="stopped";copy.limits.events=0;
  assert.equal(store.snapshot(true).agents[0].state,"running");
  const output=store.output();output.events[0].text="tampered";
  assert.notEqual(store.output().events[0].text,"tampered");
  store.complete(request.id,"answer");
  store.observe(request.id,second,{kind:"message",text:"after completion"});
  assert.ok(!JSON.stringify(store.output()).includes("after completion"));
});

test("missing cached usage stays unknown and later partial usage cannot double-count it",(t)=>{
  const store=new ActivityStore(fixture(t));store.queue(request);
  const attempt=store.beginAttempt(request.id,"0.173.0");
  store.observe(request.id,attempt,{kind:"usage",text:"input only",tokens:5});
  assert.equal(store.snapshot(true).agents[0].cachedTokens,undefined);
  store.observe(request.id,attempt,{kind:"usage",text:"usage",tokens:5,cachedTokens:2});
  store.observe(request.id,attempt,{kind:"usage",text:"input only",tokens:5});
  store.observe(request.id,attempt,{kind:"usage",text:"usage",tokens:5,cachedTokens:2});
  assert.equal(store.snapshot(true).agents[0].tokens,5);
  assert.equal(store.snapshot(true).agents[0].cachedTokens,2);
});

test("a resumed request preserves already observed spend instead of resetting it to zero",(t)=>{
  const dir=fixture(t),old=new ActivityStore(dir);
  old.queue(request);const attempt=old.beginAttempt(request.id,"0.173.0");
  old.observe(request.id,attempt,{kind:"usage",text:"usage",tokens:42,cachedTokens:10});
  old.transition(request.id,"stopped","stopped");
  const next=new ActivityStore(dir);next.queue(request);
  const resumed=next.beginAttempt(request.id,"0.173.0");
  next.observe(request.id,resumed,{kind:"usage",text:"usage",tokens:20,cachedTokens:5});
  assert.equal(next.snapshot(true).agents[0].tokens,62);
  assert.equal(next.snapshot(true).agents[0].cachedTokens,15);
});

test("loaded active rows stay unconfirmed even when another request owns the current execution",(t)=>{
  const dir=fixture(t);fs.writeFileSync(path.join(dir,"activity.json"),JSON.stringify({version:1,cursor:0,agents:[{...request,state:"running",attempt:1,pid:54321,history:"live"}]}));
  const store=new ActivityStore(dir);
  assert.equal(store.snapshot(true).agents[0].state,"unknown");
  store.queue({...request,id:"ask-"+"b".repeat(24),agent:"current"});
  assert.equal(store.snapshot(true).agents.find(item=>item.id===request.id).state,"unknown");
  store.finishPending("stopped","current run stopped");
  assert.equal(store.snapshot(true).agents.find(item=>item.id===request.id).state,"unknown");
});

test("a journaled cached answer reconciles a stale active row without inventing an end timestamp",(t)=>{
  const dir=fixture(t);fs.writeFileSync(path.join(dir,"activity.json"),JSON.stringify({version:1,cursor:0,agents:[{...request,state:"running",attempt:1,pid:54321,history:"live"}]}));
  const store=new ActivityStore(dir);store.savedResult(request,"cached answer");
  const row=store.snapshot(true).agents[0];
  assert.equal(row.state,"completed");assert.equal(row.pid,undefined);assert.equal(row.endedAt,undefined);assert.equal(row.history,"replayed");
  assert.equal(store.output().events[0].text,"cached answer");assert.equal(store.output().events[0].time,undefined);
  assert.equal(new ActivityStore(dir).snapshot(false).agents[0].state,"completed");
});

test("a new execution must reclaim each ask before certifying its process",(t)=>{
  const store=new ActivityStore(fixture(t));store.queue(request);store.beginAttempt(request.id,"0.173.0");store.transition(request.id,"running","started",{pid:54321});
  store.beginExecution();assert.equal(store.snapshot(true).agents[0].state,"unknown");
  store.queue(request);assert.equal(store.snapshot(true).agents[0].state,"queued");assert.equal(store.snapshot(true).agents[0].pid,undefined);
});

test("legacy saved answers have no invented timestamps or live history and do not write files",(t)=>{
  const dir=fixture(t),store=new ActivityStore(dir,true);
  store.savedResult(request,{approved:true});store.savedResult(request,"do not duplicate");
  const item=store.snapshot(false).agents[0];
  assert.equal(item.state,"completed");assert.equal(item.history,"saved_result");assert.equal(item.startedAt,undefined);
  assert.equal(store.output().events.length,1);assert.equal(store.output().events[0].time,undefined);
  assert.match(store.output().events[0].text,/"approved": true/);
  assert.deepEqual(fs.readdirSync(dir),[]);
});

test("metadata and output corruption are advisory, and torn or non-public records never become output",(t)=>{
  const dir=fixture(t);
  fs.writeFileSync(path.join(dir,"activity.json"),JSON.stringify({version:99,agents:[]}));
  fs.writeFileSync(path.join(dir,"agent-output.jsonl"),[
    JSON.stringify({id:1,askId:request.id,agent:"worker",seq:1,attempt:1,kind:"reasoning",text:"NEVER_EXPOSE_THIS"}),
    JSON.stringify({id:2,askId:request.id,agent:"worker",seq:1,attempt:1,kind:"message",text:"public"}),
    '{"torn":',
  ].join("\n"));
  const store=new ActivityStore(dir,true);
  assert.match(store.snapshot(false).storageError,/metadata/i);
  assert.deepEqual(store.output().events.map(event=>event.text),["public"]);
  assert.equal(store.output().truncated,true);
});

test("a missing output file is marked incomplete when metadata records earlier output",(t)=>{
  const dir=fixture(t);fs.writeFileSync(path.join(dir,"activity.json"),JSON.stringify({version:1,cursor:12,agents:[]}));
  const store=new ActivityStore(dir,true);
  assert.equal(store.snapshot(false).truncated,true);
  assert.equal(store.output().truncated,true);
  assert.equal(store.output().events.length,0);
});

test("UTF-8 metadata stays within its read limit and preserves the newest cards and attempts", t => {
  const dir = fixture(t), store = new ActivityStore(dir);
  for (let i = 0; i < 4; i++) {
    const id = "ask-" + i;
    store.queue({ ...request, id, phase: "Я".repeat(200000) });
    store.beginAttempt(id, "1");
    store.complete(id, "done");
  }
  const saved = new ActivityStore(dir, true).snapshot(false);
  assert.ok(fs.statSync(path.join(dir, "activity.json")).size <= saved.limits.bytes);
  assert.equal(saved.storageError, undefined);
  assert.equal(saved.truncated, true);
  assert.equal(saved.agents.length + saved.agentsDiscarded, 4);
  assert.equal(saved.attempts.length + saved.attemptsDiscarded, 4);
  assert.equal(saved.agents.at(-1).id, "ask-3");
  assert.equal(saved.attempts.at(-1).askId, "ask-3");
});

test("large local histories and metadata are bounded on read and marked as incomplete",(t)=>{
  const dir=fixture(t);
  fs.writeFileSync(path.join(dir,"activity.json"),"x".repeat(3*1024*1024));
  const output=path.join(dir,"agent-output.jsonl");
  fs.writeFileSync(output," ".repeat(5*1024*1024)+"\n"+JSON.stringify({id:100,askId:request.id,agent:"worker",seq:1,attempt:1,kind:"message",text:"last public line"})+"\n");
  const store=new ActivityStore(dir,true);
  assert.match(store.snapshot(false).storageError,/limit/i);
  assert.equal(store.output().events[0].text,"last public line");assert.equal(store.output().truncated,true);
});

test("large fan-outs retain a bounded recent agent list and explicitly count omitted cards",(t)=>{
  const dir=fixture(t),store=new ActivityStore(dir,true);
  for(let i=0;i<510;i++)store.savedResult({...request,id:"id-"+i,agent:"worker-"+i},"saved");
  const snapshot=store.snapshot(false);
  assert.ok(snapshot.agents.length<510);assert.ok(snapshot.agentsDiscarded>0);assert.equal(snapshot.truncated,true);
  assert.equal(snapshot.agents.at(-1).agent,"worker-509");
  assert.ok(!snapshot.agents.some(agent=>agent.agent==="worker-0"));
});

test("card eviction keeps queued retries distinct and attempt retention is bounded", t => {
  const store = new ActivityStore(fixture(t), true);
  const { limits } = store.snapshot(true);
  store.queue(request);
  for (let i = 0; i < limits.agents; i++) store.queue({ ...request, id: "queued-" + i });
  assert.equal(store.beginAttempt(request.id, "1"), 1);
  store.transition(request.id, "retrying", "retry");
  assert.equal(store.beginAttempt(request.id, "1"), 2);
  store.complete(request.id, "answer");
  for (let i = 0; i < limits.attempts; i++) {
    const id = "other-" + i;
    store.queue({ ...request, id });
    store.beginAttempt(id, "1");
    store.complete(id, "ok");
  }
  const snapshot = store.snapshot(false);
  assert.equal(snapshot.attempts.length, limits.attempts);
  assert.equal(snapshot.attemptsDiscarded, 2);
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.attempts[0].askId, "other-0");
});
