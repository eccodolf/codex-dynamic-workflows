import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as driver from "../dist/subagent.js";

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"wf-launcher-"));
  const desktop=path.join(root,"desktop"),npm=path.join(root,"npm prefix with spaces");
  const pkg=path.join(npm,"node_modules","@openai","codex");
  fs.mkdirSync(desktop,{recursive:true});fs.mkdirSync(path.join(pkg,"bin"),{recursive:true});
  fs.writeFileSync(path.join(desktop,"codex.exe"),"old executable fixture — must never be executed");
  fs.writeFileSync(path.join(npm,"codex.ps1"),"npm launcher fixture");
  const entry=path.join(pkg,"bin","codex.js");
  const update=(version,reported=version)=>{
    fs.writeFileSync(path.join(pkg,"package.json"),JSON.stringify({name:"@openai/codex",version,type:"module",bin:{codex:"bin/codex.js"}}));
    fs.writeFileSync(entry,`process.stdout.write(${JSON.stringify(`codex-cli ${reported}\n`)});`);
  };
  update("0.173.0");
  const env={Path:`${desktop};${npm}`};
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:200}));
  return {root,desktop,npm,pkg,entry,env,update};
}
function resolve(options) {
  assert.equal(typeof driver.resolveCodexLaunch,"function","the driver must expose deterministic launcher resolution");
  return driver.resolveCodexLaunch(options);
}

test("the Codex process that starts the server wins over a separate npm install", (t)=>{
  const f=fixture(t);
  const parent=path.join(f.root,process.platform==="win32"?"codex.exe":"codex");
  fs.copyFileSync(process.execPath,parent);
  fs.chmodSync(parent,0o755);
  const childCode=`
    const {resolveCodexLaunch} = await import(${JSON.stringify(new URL("../dist/launcher.js",import.meta.url).href)});
    const env = ${JSON.stringify(f.env)};
    console.log(JSON.stringify([
      resolveCodexLaunch({env}),
      resolveCodexLaunch({env:{...env,CODEX_BIN:process.execPath}}),
    ]));
  `;
  const parentCode=`
    const {execFileSync} = require("node:child_process");
    execFileSync(process.argv[1],["--input-type=module","-e",process.argv[2]],{stdio:"inherit"});
  `;
  const [launch,override]=JSON.parse(execFileSync(parent,["-e",parentCode,process.execPath,childCode],{
    encoding:"utf8",timeout:25000,windowsHide:true,
  }));
  assert.deepEqual(launch,{command:parent,argsPrefix:[],source:"parent",launcher:parent});
  assert.equal(override.source,"override");
  assert.equal(override.command,process.execPath);
});

test("without a Codex parent, an old desktop EXE does not shadow the npm CLI on Windows", (t)=>{
  const f=fixture(t);
  assert.equal(driver.codexBinary({platform:"win32",env:f.env}),process.execPath);
  const launch=resolve({platform:"win32",env:f.env});
  assert.equal(launch.command,process.execPath);
  assert.deepEqual(launch.argsPrefix,[f.entry]);
  assert.equal(launch.source,"npm");
});

test("an explicit executable override wins over npm auto-discovery", (t)=>{
  const f=fixture(t),custom=path.join(f.desktop,"codex.exe");
  const launch=resolve({platform:"win32",env:{...f.env,CODEX_BIN:custom}});
  assert.equal(launch.command,custom);
  assert.deepEqual(launch.argsPrefix,[]);
  assert.equal(launch.source,"override");
});

test("stable npm prefix and APPDATA discovery work even when the parent PATH omits npm", (t)=>{
  const f=fixture(t);
  assert.deepEqual(resolve({platform:"win32",env:{NPM_CONFIG_PREFIX:f.npm}}).argsPrefix,[f.entry]);
  const appData=path.join(f.root,"appdata");
  fs.mkdirSync(appData);fs.cpSync(f.npm,path.join(appData,"npm"),{recursive:true});
  assert.deepEqual(resolve({platform:"win32",env:{APPDATA:appData}}).argsPrefix,[path.join(appData,"npm","node_modules","@openai","codex","bin","codex.js")]);
});

test("explicit JavaScript and standard npm PowerShell shims launch through Node, never shell true", (t)=>{
  const f=fixture(t);
  for(const file of [f.entry,path.join(f.npm,"codex.ps1")]) {
    const launch=resolve({platform:"win32",env:{CODEX_BIN:file}});
    assert.equal(launch.command,process.execPath);
    assert.deepEqual(launch.argsPrefix,[f.entry]);
    assert.equal(launch.source,"override");
  }
  assert.throws(()=>resolve({platform:"win32",env:{CODEX_BIN:path.join(f.root,"custom.ps1")}}),/cmd|JavaScript|npm/);
});

test("normal PATH behavior remains available without npm or on non-Windows systems", ()=>{
  for(const platform of ["win32","linux"]) {
    const launch=resolve({platform,env:{PATH:""}});
    assert.equal(launch.command,"codex");
    assert.deepEqual(launch.argsPrefix,[]);
    assert.equal(launch.source,"path");
  }
});

test("a broken npm installation fails clearly instead of silently falling back to the desktop EXE", (t)=>{
  const f=fixture(t);
  fs.writeFileSync(path.join(f.pkg,"package.json"),JSON.stringify({name:"@openai/codex",bin:{codex:"../../../escape.js"}}));
  assert.throws(()=>resolve({platform:"win32",env:f.env}),/entry|outside|escape/i);
});

test("new-run probes see npm updates at the same path and report actual CLI version, not package metadata", async(t)=>{
  const f=fixture(t);
  assert.equal(typeof driver.prepareCodexRuntime,"function");
  const options={platform:"win32",env:f.env,cwd:f.root};
  const first=await driver.prepareCodexRuntime(options);
  assert.equal(first.version,"0.173.0");
  f.update("9.9.9","0.174.0");
  const next=await driver.prepareCodexRuntime(options);
  assert.equal(next.version,"0.174.0");
  assert.deepEqual(next.argsPrefix,first.argsPrefix);
  assert.equal(next.command,first.command);
});
