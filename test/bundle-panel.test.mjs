import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { parseHTML } from "linkedom";
import { rpcClient, rpcBody } from "./rpc.mjs";
import { setupStub, waitFor, workflowFixture } from "./helpers.mjs";

test("the isolated standalone bundle serves a working self-contained monitor client without node_modules",async(t)=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"wf-bundle-panel-"));
  const home=path.join(root,"home"),workspace=path.join(root,"project"),plugin=path.join(home,"plugins","cache","demo","codex-dynamic-workflows","0.6.0");
  fs.mkdirSync(workspace,{recursive:true});fs.mkdirSync(path.join(plugin,"dist"),{recursive:true});
  const entry=path.join(plugin,"dist","index.mjs");
  fs.copyFileSync(path.resolve("dist/index.js"),entry);
  fs.cpSync(path.resolve("dist/tslib"),path.join(plugin,"dist","tslib"),{recursive:true});
  const previous=process.env.CODEX_BIN,stub=setupStub(path.join(root,"stub"));
  let client,window;const timers=[];
  t.after(async()=>{
    window?.dispatchEvent(new window.Event("pagehide"));for(const timer of timers)clearInterval(timer);
    await client?.close();
    if(previous===undefined)delete process.env.CODEX_BIN;else process.env.CODEX_BIN=previous;
    fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});
  });
  client=await rpcClient(entry,{cwd:plugin,env:{NODE_PATH:"",CODEX_BIN:stub,CODEX_HOME:home,CODEX_MODELS_CACHE:path.join(home,"models_cache.json"),CODEX_WF_ROOT:workspace,CODEX_WF_DATA_DIR:path.join(root,"state"),CODEX_WF_HOME:path.join(root,"saved")}});
  const created=rpcBody(await client.call("workflow_create",{workspace,name:"Демо: изолированный бандл",auto_confirm:true,sandbox:"read-only",script:workflowFixture('phase("Demo");const answer=await agent("bundle-agent").ask("UI_BUNDLE");report({demo:true,answer});return answer;')}));
  let status;
  for(let i=0;i<20;i++){
    status=rpcBody(await client.call("workflow_status",{run_id:created.run_id}));
    if(["completed","errored"].includes(status.status))break;
    await client.call("workflow_wait",{run_id:created.run_id,timeout_ms:1000});
  }
  assert.equal(status.status,"completed",JSON.stringify(status.error));
  assert.equal(status.workspace,workspace);assert.equal(fs.existsSync(path.join(plugin,"node_modules")),false);
  const link=new URL(rpcBody(await client.call("workflow_view",{run_id:created.run_id})).url);
  const html=await(await fetch(new URL("/",link))).text(),script=await(await fetch(new URL("/app.js",link))).text();
  ({window}=parseHTML(html));
  window.HTMLElement.prototype.scrollIntoView ??= function(){};
  class Stream{addEventListener(){}close(){}}
  const requests=[];
  const localFetch=(route,options)=>{
    const url=new URL(route,link);assert.equal(url.origin,link.origin);requests.push(url);
    return fetch(url,options);
  };
  vm.runInNewContext(script,{window,document:window.document,location:{hash:link.hash},navigator:{clipboard:{writeText:async()=>{}}},fetch:localFetch,EventSource:Stream,URLSearchParams,Intl,Date,AbortSignal,setInterval:(fn,ms)=>{const timer=setInterval(fn,ms);timers.push(timer);return timer;},clearInterval});
  await waitFor(()=>window.document.getElementById("output").textContent.includes("UI_BUNDLE"));
  assert.match(window.document.getElementById("agents").textContent,/bundle-agent/);
  assert.match(window.document.getElementById("result").textContent,/UI_BUNDLE/);
  assert.match(window.document.getElementById("reports").textContent,/demo/);
  assert.equal(window.document.getElementById("notice").hidden,true);
  assert.ok(requests.some(url=>url.pathname==="/api/output"));
});
