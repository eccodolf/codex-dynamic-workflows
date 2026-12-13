import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Engine } from "../dist/engine.js";
import { Store } from "../dist/store.js";
import { storageOptions } from "../dist/storage.js";
import { callTool } from "../dist/tools.js";
import { waitFor, workflowFixture } from "./helpers.mjs";

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"wf-storage-"));
  const cache=path.join(root,"plugin-cache"),project=path.join(root,"actual-project"),runsRoot=path.join(root,"persistent","runs");
  fs.mkdirSync(cache);fs.mkdirSync(project);fs.writeFileSync(path.join(project,"note.txt"),"project data");
  const engine=new Engine(cache,storageOptions(cache,cache,{CODEX_HOME:path.join(root,"home"),CODEX_WF_DATA_DIR:path.dirname(runsRoot)}));
  const ctx={engine,store:new Store(cache),pluginRoot:cache};
  t.after(async()=>{await ctx.viewer?.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});});
  return {root,cache,project,runsRoot,engine,ctx};
}
const parse=(r)=>{assert.ok(!r.isError,r.text);return JSON.parse(r.text);};

test("a plugin-root default is rejected instead of silently writing into the version cache", async(t)=>{
  const f=fixture(t);
  const response=await callTool(f.ctx,"workflow_create",{name:"wrong-root",script:workflowFixture("return 1;")});
  assert.equal(response.isError,true);
  assert.match(response.text,/workspace|working directory/i);
  assert.equal(fs.existsSync(path.join(f.cache,".codex-workflow")),false);
});

test("an unknown MCP caller root is rejected even when the server cwd is outside the plugin", async(t)=>{
  const f=fixture(t);f.ctx.engine=new Engine(f.project,{runsRoot:f.runsRoot});f.ctx.workspaceHint=async()=>undefined;
  const result=await callTool(f.ctx,"workflow_create",{script:workflowFixture("return 1;")});
  assert.equal(result.isError,true);assert.match(result.text,/workspace|working directory/i);
  assert.equal(fs.existsSync(path.join(f.project,".codex-workflow")),false);
});

test("explicit workspace controls relative paths, files and world.run, while history stays outside the plugin", async(t)=>{
  const f=fixture(t);
  fs.writeFileSync(path.join(f.project,"task.ts"),workflowFixture('phase("Project"); const note=await files.read("note.txt"); const cwd=await world.run("node",["-e","process.stdout.write(process.cwd())"]); return {note,cwd:cwd.stdout};'));
  const created=parse(await callTool(f.ctx,"workflow_create",{workspace:f.project,path:"task.ts",auto_confirm:true}));
  const run=f.engine.getRun(created.run_id);
  await waitFor(()=>["completed","errored"].includes(run.meta.status));
  assert.equal(run.meta.status,"completed",JSON.stringify(run.snapshot().error));
  assert.equal(run.meta.workspace,f.project);
  assert.ok(run.meta.scriptPath.startsWith(f.runsRoot+path.sep));
  assert.deepEqual(JSON.parse(JSON.stringify(run.snapshot().result)),{note:"project data",cwd:f.project});
  assert.equal(run.snapshot().workspace,f.project);
  assert.equal(fs.existsSync(path.join(f.cache,".codex-workflow")),false);
  const afterUpdate=new Engine(path.join(f.root,"plugin-cache-next-version"),{runsRoot:f.runsRoot});
  assert.equal(afterUpdate.getRun(run.id).meta.workspace,f.project);
  const revised=afterUpdate.amendRun(afterUpdate.getRun(run.id),{name:"same-project"});
  await waitFor(()=>["completed","errored"].includes(revised.meta.status));
  assert.equal(revised.meta.workspace,f.project);
});

test("workspace must be an existing absolute directory", async(t)=>{
  const f=fixture(t);
  for(const workspace of ["relative",path.join(f.root,"missing"),path.join(f.project,"note.txt")]) {
    const response=await callTool(f.ctx,"workflow_create",{workspace,script:workflowFixture("return 1;")});
    assert.equal(response.isError,true);
  }
});

test("a single client workspace hint can supply the caller root without using the plugin root", async(t)=>{
  const f=fixture(t);f.ctx.workspaceHint=async()=>f.project;
  const created=parse(await callTool(f.ctx,"workflow_create",{script:workflowFixture("return 1;")}));
  assert.equal(f.engine.getRun(created.run_id).meta.workspace,f.project);
});

test("legacy cache histories remain readable and cannot be mutated or resumed", async(t)=>{
  const f=fixture(t),oldEngine=new Engine(f.cache);
  const old=oldEngine.createRun({name:"legacy",script:workflowFixture('log("old result"); return 1;')});
  await old.startExecution();old.journal.close();
  const names=fs.readdirSync(old.dir).sort();
  const before=Object.fromEntries(names.map(name=>[name,fs.readFileSync(path.join(old.dir,name),"utf8")]));
  const current=new Engine(path.join(f.root,"next-cache"),{runsRoot:f.runsRoot,legacyRunDirs:[oldEngine.runsDir()]});
  const loaded=current.getRun(old.id);
  assert.equal(loaded.snapshot().readOnly,true);
  assert.equal(loaded.meta.status,"completed");
  await assert.rejects(loaded.startExecution(),/read.only|legacy/i);
  assert.throws(()=>loaded.stop("test"),/read.only|legacy/i);
  assert.throws(()=>loaded.fillHole("anything","return;"),/read.only|legacy/i);
  assert.throws(()=>current.amendRun(loaded,{name:"must-not-change"}),/read.only|legacy/i);
  assert.deepEqual(fs.readdirSync(old.dir).sort(),names);
  for(const name of names)assert.equal(fs.readFileSync(path.join(old.dir,name),"utf8"),before[name]);
  assert.ok(current.listRuns().some(r=>r.id===old.id));
});

test("snippet, saved workflow and fill paths use the selected project, never the MCP process cwd", async(t)=>{
  const f=fixture(t);
  fs.writeFileSync(path.join(f.project,"snippet.ts"),'return await files.read("note.txt");');
  const evaluated=parse(await callTool(f.ctx,"workflow_eval_snippet",{workspace:f.project,path:"snippet.ts"}));
  assert.equal(evaluated.result,"project data");
  fs.writeFileSync(path.join(f.project,"saved.ts"),workflowFixture('return await files.read("note.txt");'));
  const saved=parse(await callTool(f.ctx,"workflow_save",{workspace:f.project,name:"project-flow",description:"Project flow",scope:"project",script_path:"saved.ts"}));
  assert.ok(saved.saved.file.startsWith(f.project+path.sep));
  assert.equal(parse(await callTool(f.ctx,"workflow_list_saved",{workspace:f.project,scope:"project"})).workflows[0].name,"project-flow");
  const created=parse(await callTool(f.ctx,"workflow_create",{workspace:f.project,saved:{name:"project-flow"},auto_confirm:true}));
  await waitFor(()=>f.engine.getRun(created.run_id).meta.status==="completed");
  assert.equal(f.engine.getRun(created.run_id).snapshot().result,"project data");
  const waiting=parse(await callTool(f.ctx,"workflow_create",{workspace:f.project,script:workflowFixture('return await hole<string>("fill", "continue");'),auto_confirm:true}));
  const run=f.engine.getRun(waiting.run_id);
  await waitFor(()=>run.meta.status==="waiting_holes");
  fs.writeFileSync(path.join(f.project,"fill.ts"),'return await files.read("note.txt");');
  const fill = { run_id: run.id, hole: "fill", path: "fill.ts" };
  const draft = parse(await callTool(f.ctx, "workflow_fill_hole", fill));
  assert.equal(draft.prepared, true);
  assert.equal(parse(await callTool(f.ctx, "workflow_fill_hole", { ...fill, confirmation: draft.confirmation })).spliced, true);
  await waitFor(()=>run.meta.status==="completed");
  assert.equal(run.snapshot().result,"project data");
});

test("all legacy mutation entry points refuse writes, including an unstarted run with no journal", async(t)=>{
  const f=fixture(t),oldEngine=new Engine(f.cache);
  const old=oldEngine.createRun({name:"prepared",script:workflowFixture("return 1;")});
  old.journal.close();fs.unlinkSync(path.join(old.dir,"journal.jsonl"));
  const engine=new Engine(f.project,{runsRoot:f.runsRoot,legacyRunDirs:[oldEngine.runsDir()]});
  const run=engine.getRun(old.id),ctx={engine,store:new Store(f.project)};
  for(const action of [()=>run.resume(),()=>run.answerQuestion("q","a"),()=>run.supersede("wf-next-run"),()=>run.failRun("no"),()=>run.saveMeta(),()=>run.journal.append({k:"log",line:"no"})]) assert.throws(action,/read.only|legacy/i);
  for(const name of ["workflow_start","workflow_pause","workflow_resume","workflow_stop","workflow_amend"]){
    const response=await callTool(ctx,name,{run_id:old.id});
    assert.equal(response.isError,true,name);
    assert.match(response.text,/read.only|legacy/i);
  }
  assert.equal(fs.existsSync(path.join(old.dir,"journal.jsonl")),false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(old.dir,"meta.json"),"utf8")).status,"awaiting_confirmation");
});

test("storage discovery stays within this plugin's immediate version siblings", (t)=>{
  const f=fixture(t),home=path.join(f.root,"isolated-home");
  const namespace=path.join(home,"plugins","cache","owner","codex-dynamic-workflows");
  const plugin=path.join(namespace,"0.6.0");
  for(const version of ["0.5.0","0.6.0","scratch"])fs.mkdirSync(path.join(namespace,version),{recursive:true});
  const options=storageOptions(f.project,plugin,{CODEX_HOME:home});
  assert.equal(options.runsRoot,path.join(home,"dynamic-workflows","runs"));
  assert.ok(options.legacyRunDirs.includes(path.join(namespace,"0.5.0",".codex-workflow","runs")));
  assert.ok(!options.legacyRunDirs.some(dir=>dir.includes("scratch")));
  assert.ok(options.legacyRunDirs.every(dir=>dir.startsWith(f.project+path.sep)||dir.startsWith(namespace+path.sep)));
  const external=storageOptions(f.project,f.cache,{CODEX_WF_DATA_DIR:path.join(f.root,"state")});
  assert.equal(external.runsRoot,path.join(f.root,"state","runs"));
  assert.equal(fs.existsSync(path.join(f.root,"state")),false,"discovery must not write");
});

test("stored run status remains readable when an optional caller workspace no longer exists",async(t)=>{
  const f=fixture(t);f.ctx.engine=new Engine(path.join(f.root,"deleted-project"),{runsRoot:f.runsRoot});f.ctx.explicitWorkspace=true;
  const run=f.ctx.engine.createRun({name:"stored",workspace:f.project,script:workflowFixture("return 1;")});
  const result=parse(await callTool(f.ctx,"workflow_status",{run_id:run.id}));
  assert.equal(result.id,run.id);assert.equal(result.workspace,f.project);
});

test("another engine sees a run finish after first reading its history", async (t) => {
  const f = fixture(t);
  const run = f.engine.createRun({ name: "shared", workspace: f.project, script: workflowFixture("return 42;") });
  const observer = new Engine(f.project, { runsRoot: f.runsRoot });
  const ctx = { engine: observer, store: new Store(f.project) };
  assert.equal(parse(await callTool(ctx, "workflow_status", { run_id: run.id })).status, "awaiting_confirmation");
  assert.equal(parse(await callTool(ctx, "workflow_list_runs", {})).runs[0].status, "awaiting_confirmation");

  await run.startExecution();

  const status = parse(await callTool(ctx, "workflow_status", { run_id: run.id }));
  assert.equal(status.status, "completed");
  assert.equal(status.result, 42);
  assert.equal(parse(await callTool(ctx, "workflow_list_runs", {})).runs[0].status, "completed");
});

test("another engine can reach the next hole without changing the saved status", async (t) => {
  const f = fixture(t);
  const run = f.engine.createRun({
    name: "two holes",
    script: workflowFixture('await hole<void>("first", "Continue"); await hole<void>("second", "Continue");'),
  });
  await run.startExecution();
  assert.deepEqual(run.snapshot().holes.map((hole) => hole.name), ["first"]);

  const observer = new Engine(f.project, { runsRoot: f.runsRoot });
  const other = observer.getRun(run.id);
  assert.deepEqual(other.fillHole("first", "return;"), { ok: true, restarted: true });
  await waitFor(() => other.meta.status === "waiting_holes");

  const refreshed = f.engine.getRun(run.id).snapshot();
  assert.equal(refreshed.status, "waiting_holes");
  assert.deepEqual(refreshed.holes.map((hole) => hole.name), ["second"]);
});

test("history lists metadata even when the execution journal cannot be opened", (t) => {
  const f = fixture(t);
  const run = f.engine.createRun({ name: "metadata only", script: workflowFixture("return 1;") });
  run.journal.close();
  const journal = path.join(run.dir, "journal.jsonl");
  fs.rmSync(journal, { force: true });
  fs.mkdirSync(journal);

  const observer = new Engine(f.project, { runsRoot: f.runsRoot });
  assert.deepEqual(observer.listRuns().map((entry) => entry.id), [run.id]);
});

test("new prepared runs survive a server restart and invalid run ids cannot escape the store", (t)=>{
  const f=fixture(t);
  const run=f.engine.createRun({name:"prepared",workspace:f.project,script:workflowFixture("return 1;")});
  const restored=new Engine(f.cache,{runsRoot:f.runsRoot});
  assert.equal(restored.getRun(run.id).meta.status,"awaiting_confirmation");
  assert.equal(restored.getRun(run.id).readOnly,false);
  for(const id of ["../outside","wf-a-../../meta","", "C:\\outside"]) assert.throws(()=>restored.getRun(id),/invalid/);
  fs.mkdirSync(path.join(f.runsRoot,"wf-bad-data"));
  fs.writeFileSync(path.join(f.runsRoot,"wf-bad-data","meta.json"),"not json");
  assert.equal(restored.listRuns().length,1);
});
