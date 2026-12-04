import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { rpcClient, rpcBody } from "./rpc.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf-mcp-storage-"));
  const home = path.join(root, "codex-home"), project = path.join(root, "project");
  const namespace = path.join(home, "plugins", "cache", "owner", "codex-dynamic-workflows");
  fs.mkdirSync(project, { recursive: true }); fs.writeFileSync(path.join(project, "note.txt"), "caller project");
  const clients = [];
  t.after(async () => { for (const client of clients) await client.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  return {
    root, home, project, namespace,
    async client(version, options = {}) {
      const plugin = path.join(namespace, version);
      fs.mkdirSync(path.join(plugin, "dist"), { recursive: true });
      fs.copyFileSync(path.resolve("dist/index.js"), path.join(plugin, "dist", "index.js"));
      fs.cpSync(path.resolve("dist/tslib"), path.join(plugin, "dist", "tslib"), { recursive: true });
      const client = await rpcClient(path.join(plugin, "dist", "index.js"), { cwd: plugin, ...options, env: { CODEX_HOME: home, CODEX_WF_ROOT: "", CODEX_WF_DATA_DIR: "", ...options.env } });
      clients.push(client); return { ...client, plugin };
    },
  };
}

test("MCP rejects an unknown caller root and persists explicit-workspace runs across plugin versions", async (t) => {
  const f = fixture(t), first = await f.client("0.6.0");
  const rejected = await first.call("workflow_create", { script: "return 1;" });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /workspace|working directory/i);
  assert.equal(fs.existsSync(path.join(first.plugin, ".codex-workflow")), false);
  const created = rpcBody(await first.call("workflow_create", { workspace: f.project, script: 'return await files.read("note.txt");' }));
  rpcBody(await first.call("workflow_start", { run_id: created.run_id }));
  let snapshot;
  for (let i = 0; i < 10; i++) {
    snapshot = rpcBody(await first.call("workflow_status", { run_id: created.run_id }));
    if (snapshot.status === "completed") break;
    await first.call("workflow_wait", { run_id: created.run_id, timeout_ms: 1000 });
  }
  assert.equal(snapshot.result, "caller project");
  assert.ok(snapshot.scriptPath.startsWith(path.join(f.home, "dynamic-workflows", "runs") + path.sep), snapshot.scriptPath);
  assert.equal(snapshot.workspace, f.project);
  await first.close();
  const next = await f.client("0.6.1");
  const restored = rpcBody(await next.call("workflow_status", { run_id: created.run_id }));
  assert.equal(restored.status, "completed"); assert.equal(restored.workspace, f.project); assert.equal(restored.readOnly, false);
  assert.ok(rpcBody(await next.call("workflow_list_runs")).runs.some((run) => run.id === created.run_id));
});

test("selected and advertised caller projects expose their legacy history read-only", async (t) => {
  const f=fixture(t),id="wf-project-00000001",legacy=path.join(f.project,".codex-workflow","runs",id);
  fs.mkdirSync(legacy,{recursive:true});const scriptPath=path.join(legacy,"script.ts");
  fs.writeFileSync(scriptPath,"return 1;");
  const meta=JSON.stringify({id,name:"project-local legacy",status:"completed",createdAt:"2026-12-01T00:00:00.000Z",workspace:f.project,scriptPath,maxConcurrency:4,sandbox:"read-only",args:{}});
  fs.writeFileSync(path.join(legacy,"meta.json"),meta);
  const advertised=await f.client("0.6.0",{roots:[{uri:pathToFileURL(f.project).href}]});
  const listed=rpcBody(await advertised.call("workflow_list_runs"));
  assert.ok(listed.runs.some(run=>run.id===id&&run.readOnly));
  assert.equal(rpcBody(await advertised.call("workflow_status",{run_id:id})).readOnly,true);
  await advertised.close();
  const explicit=await f.client("0.6.1");
  assert.equal(rpcBody(await explicit.call("workflow_status",{run_id:id,workspace:f.project})).readOnly,true);
  assert.ok(rpcBody(await explicit.call("workflow_list_runs",{workspace:f.project})).runs.some(run=>run.id===id));
  assert.equal(fs.readFileSync(path.join(legacy,"meta.json"),"utf8"),meta);
  assert.deepEqual(fs.readdirSync(legacy).sort(),["meta.json","script.ts"]);
});

test("MCP uses one advertised file root, but never guesses among multiple roots", async (t) => {
  const f = fixture(t);
  const one = await f.client("0.6.0", { roots: [{ uri: pathToFileURL(f.project).href, name: "Project" }] });
  const created = rpcBody(await one.call("workflow_create", { script: "return 1;" }));
  assert.equal(rpcBody(await one.call("workflow_status", { run_id: created.run_id })).workspace, f.project);
  await one.close();
  const two = await f.client("0.6.1", { roots: [{ uri: pathToFileURL(f.project).href }, { uri: pathToFileURL(f.root).href }] });
  const rejected = await two.call("workflow_create", { script: "return 1;" });
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /workspace|working directory/i);
});

test("MCP discovers only this plugin's version-sibling legacy history and honors a persistent data override", async (t) => {
  const f = fixture(t), id = "wf-legacy-00000000";
  const legacy = path.join(f.namespace, "0.5.0", ".codex-workflow", "runs", id);
  fs.mkdirSync(legacy, { recursive: true });
  const scriptPath = path.join(legacy, "script.ts"); fs.writeFileSync(scriptPath, "return 1;");
  fs.writeFileSync(path.join(legacy, "meta.json"), JSON.stringify({ id, name: "legacy", status: "completed", createdAt: "2026-12-01T00:00:00.000Z", workspace: f.project, scriptPath, maxConcurrency: 4, sandbox: "read-only", args: {} }));
  const data = path.join(f.root, "persistent-data");
  const client = await f.client("0.6.0", { env: { CODEX_WF_DATA_DIR: data } });
  const snapshot = rpcBody(await client.call("workflow_status", { run_id: id }));
  assert.equal(snapshot.readOnly, true); assert.equal(snapshot.status, "completed");
  assert.equal(fs.existsSync(path.join(legacy, "journal.jsonl")), false);
  const stopped = await client.call("workflow_stop", { run_id: id }); assert.equal(stopped.isError, true);
  const created = rpcBody(await client.call("workflow_create", { workspace: f.project, script: "return 1;" }));
  assert.ok(rpcBody(await client.call("workflow_status", { run_id: created.run_id })).scriptPath.startsWith(path.join(data, "runs") + path.sep));
});
