import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { Engine, realmContext } from "../dist/engine.js";
import { analyzePhases } from "../dist/graph.js";
import { buildExecSource } from "../dist/transform.js";
import { makeWorkspace, readStubCalls, setupStub, stubLogPath, waitFor, workflowFixture } from "./helpers.mjs";
let ws, engine;
before(() => { ws=makeWorkspace("wf-review"); setupStub(path.join(ws,".stub")); process.env.WF_STUB_LOG=stubLogPath(ws); engine=new Engine(ws); });
after(() => { delete process.env.WF_STUB_LOG; try { fs.rmSync(ws,{recursive:true,force:true,maxRetries:5,retryDelay:200}); } catch {} });

test("replaying a corrected read-only answer preserves both attempts and their original visit", async () => {
  const run = engine.createRun({ name: "attempts", sandbox: "read-only", script: workflowFixture(`
    interface Verdict { approved: boolean; feedback: string }
    phase("Review");
    const verdict = await agent("judge", { model: "review-model" }).ask<Verdict>("BADJSON");
    await hole<void>("next", "finish");
    return verdict;
  `) });
  const before = readStubCalls(ws).length;
  await run.startExecution();
  assert.equal(run.meta.status, "waiting_holes", JSON.stringify(run.snapshot().error));
  const { monitor: { attempts }, phaseInstances: [original] } = run.snapshot();
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts.map(a => [a.attempt, a.state, a.tokens, a.cachedTokens]),
    [[1, "retrying", 1234, 500], [2, "completed", 1234, 500]]);
  for (const a of attempts) {
    assert.ok(a.executionId && a.executionId === attempts[0].executionId);
    assert.equal(a.visitId, original.visitId);
    assert.ok(0 <= a.queuedMs && a.queuedMs <= a.startMs && a.startMs <= a.endMs);
  }
  assert.ok(attempts[1].queuedMs >= attempts[0].endMs);
  assert.ok(run.journal.all().filter(e => e.k === "usage").every(e => e.executionId === attempts[0].executionId));
  assert.equal(run.fillHole("next", "return;").ok, true);
  await waitFor(() => run.meta.status === "completed");
  const restored = new Engine(ws).getRun(run.id);
  const { monitor, usageBreakdown, tokens } = restored.snapshot();
  assert.deepEqual(monitor.attempts, attempts);
  assert.notEqual(monitor.agents[0].visitId, original.visitId);
  assert.equal(readStubCalls(ws).length - before, 2);
  assert.equal(tokens, attempts[0].tokens + attempts[1].tokens);
  assert.equal(tokens, restored.progress().usage);
  assert.deepEqual(usageBreakdown.byVisit, [{ visitId: original.visitId, tokens, cachedTokens: 1000 }]);
  assert.deepEqual(usageBreakdown.byModel, [{ model: "review-model", tokens, cachedTokens: 1000 }]);
});

test("reports introduced by one hole fill do not duplicate on a later fill", async () => {
  const run=engine.createRun({name:"nested-fill",script:workflowFixture(`await artifact.chart("p", {x:{field:"x"},y:{field:"y"}}); await hole<void>("first", "fill");`)});
  await run.startExecution();
  assert.equal(run.meta.status,"waiting_holes");
  assert.equal(run.fillHole("first", 'report({x:1,y:8},"p"); await hole<void>("second","fill");').ok,true);
  await waitFor(()=>run.meta.status==="waiting_holes"&&[...run.holesPending.values()].some(h=>h.name==="second"));
  assert.equal(run.snapshot().dashboards[0].points.length,1);
  assert.equal(run.fillHole("second",'return;').ok,true);
  await waitFor(()=>run.meta.status==="completed");
  assert.deepEqual(run.snapshot().dashboards[0].points,[{label:"1",value:8}]);
  assert.equal(run.journal.all().filter(e=>e.k==="report").length,1);
});

test("instrumentation preserves unrelated ask methods, this binding, and getter-before-argument order", async () => {
  const source=`const seen: string[]=[]; const local={count:7,get ask(){seen.push("getter"); return function(this:{count:number},...args:string[]){return this.count+args.length;};}}; const value=local.ask((seen.push("argument"),"x")); return {value,seen};`;
  const result=await new vm.Script(buildExecSource(source)).runInContext(realmContext({}));
  assert.deepEqual(JSON.parse(JSON.stringify(result)),{value:8,seen:["getter","argument"]});
});

test("property names are not treated as unrelated variables when deriving graph edges", () => {
  const {graph}=analyzePhases('const obj={answer:"constant"}; phase("A"); const answer=agent("a").ask("a"); phase("B"); await agent("b").ask(obj.answer); await answer;');
  assert.ok(!graph.edges.some(e=>e.from==="A"&&e.to==="B"),JSON.stringify(graph.edges));
});

test("multi-context helpers warn and never permanently assign all asks to the first phase", async () => {
  const run=engine.createRun({name:"helper",script:`async function query(worker:Subagent){return await worker.ask("helper");} const a=future(async()=>{phase("A");return await query(agent("a"));}); const b=future(async()=>{phase("B");return await query(agent("b"));}); await Promise.all([a,b]);`});
  await run.startExecution();assert.equal(run.meta.status,"completed",JSON.stringify(run.snapshot().error));
  assert.ok(run.snapshot().phaseGraph.warnings.some(w=>/multiple|ambiguous/i.test(w.message)));
  const phases=run.journal.all().filter(e=>e.k==="ask").map(e=>e.phase);
  assert.ok(!phases.every(p=>p==="A"),JSON.stringify(phases));
});

test("third chart publication and subsequent reports update the advertised artifact", async () => {
  const run=engine.createRun({name:"versions",script:`for(let i=1;i<=3;i++){await artifact.chart("p",{title:"Version "+i,x:{field:"x"},y:{field:"y"}});} report({x:1,y:42},"p"); return 1;`});
  await run.startExecution();assert.equal(run.meta.status,"completed",JSON.stringify(run.snapshot().error));
  const artifact=run.snapshot().artifacts.find(a=>a.id==="p");
  assert.equal(artifact.version,3);
  assert.match(fs.readFileSync(artifact.path,"utf8"),/\| 1 \| 42 \|/);
});
