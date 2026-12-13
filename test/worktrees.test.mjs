import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { acquireWorkflowOwner, Engine } from "../dist/engine.js";
import { integrate } from "../dist/integration.js";
import { Store } from "../dist/store.js";
import { callTool, TOOLS } from "../dist/tools.js";
import { assertCleanBase, collectPatch, patchPath, readPatch, savePatch, writerCheckout, worktreeDiff } from "../dist/worktrees.js";
import { releaseCleanWriter } from "../dist/maintenance.js";
import { exportRun } from "../dist/run-export.js";
import { readStubCalls, setupStub, stubLogPath, waitFor, waitRun, workflowFixture } from "./helpers.mjs";

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" }).trim();
}

function repo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wf writers "));
  const workspace = path.join(root, "main checkout");
  fs.mkdirSync(workspace);
  setupStub(root);
  process.env.WF_STUB_LOG = stubLogPath(root);
  git(workspace, "init", "-q");
  git(workspace, "config", "user.name", "Fixture");
  git(workspace, "config", "user.email", "fixture@example.org");
  fs.writeFileSync(path.join(workspace, "release-reply"), "ready");
  git(workspace, "add", ".");
  git(workspace, "commit", "-qm", "base");
  const baseHead = git(workspace, "rev-parse", "HEAD");
  const runsRoot = path.join(root, "private runs");
  const engine = new Engine(workspace, { runsRoot });
  const ctx = { engine, store: new Store(workspace) };
  t.after(async () => {
    await ctx.viewer?.close();
    for (const run of engine.runs.values()) run.journal.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  async function invoke(name, input) {
    const result = await callTool(ctx, name, input);
    assert.equal(result.isError, undefined, result.text);
    return JSON.parse(result.text);
  }
  return { root, workspace, baseHead, runsRoot, ctx, invoke };
}

const isolation = { isolation: "worktree", sandbox: "workspace-write" };

test("isolated writers use separate detached worktrees at one commit and resume in place", async t => {
  const { root, workspace, baseHead, ctx, invoke } = repo(t);
  const script = workflowFixture(`
    const left = agent("left");
    const right = agent("../right");
    await Promise.all([left.ask("WRITE_THEN_WAIT first"), right.ask("WRITE_THEN_WAIT second")]);
    return left.ask("WRITE_THEN_WAIT again");
  `);
  const draft = await invoke("workflow_create", { ...isolation, script });
  const { run_id, confirmation } = draft;
  await invoke("workflow_start", { run_id, confirmation });
  const run = ctx.engine.getRun(run_id);
  assert.equal(await waitRun(run, undefined, 25000), "completed", JSON.stringify(run.error));
  const calls = readStubCalls(root);
  const first = calls.find(c => c.prompt.includes("first"));
  const second = calls.find(c => c.prompt.includes("second"));
  const again = calls.find(c => c.prompt.includes("again"));
  assert.notEqual(first.cwd, second.cwd);
  assert.equal(first.cwd, again.cwd);
  assert.equal(again.resumed, true);
  assert.equal(git(workspace, "status", "--porcelain"), "");
  for (const { cwd } of [first, second]) {
    assert.equal(git(cwd, "rev-parse", "HEAD"), baseHead);
    assert.equal(git(cwd, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    assert.equal(path.dirname(cwd), path.join(run.dir, "worktrees"));
  }
  assert.equal(draft.settings.isolation, "worktree");
  assert.equal(draft.settings.baseHead, baseHead);
  assert.equal(draft.settings.worldCommands, "deny");
  const { patches } = await invoke("workflow_status", { run_id });
  assert.equal(run.snapshot().integration.status, "conflict");
  assert.deepEqual(run.snapshot().integration.files, ["writes.txt"]);
  assert.equal((await callTool(ctx, "workflow_apply", { run_id })).isError, true);
  assert.equal(calls.length, 3);
  for (const patch of patches) assert.ok(readPatch(run.dir, patch).length);
  assert.deepEqual(patches.map(p => p.agent), ["left", "../right"]);
  assert.deepEqual(patches[0].files, ["writes.txt"]);
  assert.match(fs.readFileSync(patches[0].path, "utf8"), /\+edit\n\+edit/);
  assert.equal(JSON.stringify(exportRun(run, true)).includes(patches[0].digest), false);
  assert.deepEqual(run.artifacts, []);
});

test("binary and hidden additions, out-of-scope deletion and staged content round-trip without touching the actual index", t => {
  const { workspace, runsRoot, baseHead } = repo(t);
  const writer = writerCheckout(runsRoot, workspace, "api", baseHead);
  const binary = Buffer.from([0, 3, 202, 255, 0, 9]);
  fs.mkdirSync(path.join(writer, "new code"));
  fs.writeFileSync(path.join(writer, "new code", ".file"), binary);
  fs.writeFileSync(path.join(writer, "new code", "a.txt"), "staged");
  git(writer, "add", "new code/a.txt");
  fs.writeFileSync(path.join(writer, "new code", "a.txt"), "working copy");
  fs.unlinkSync(path.join(writer, "release-reply"));
  const before = git(writer, "status", "--porcelain");
  const patch = collectPatch(runsRoot, writer, "api", baseHead, ["new code"]);
  assert.equal(git(writer, "status", "--porcelain"), before);
  assert.equal(git(writer, "show", ":new code/a.txt"), "staged");
  assert.deepEqual(patch.files, ["new code/.file", "new code/a.txt", "release-reply"]);
  assert.deepEqual(patch.violations, ["release-reply"]);
  assert.equal(patch.baseHead, baseHead);
  assert.match(readPatch(runsRoot, patch).toString(), /GIT binary patch/);
  assert.throws(() => writerCheckout(runsRoot, workspace, "another", baseHead, patch), /Incompatible/);
  const successor = path.join(runsRoot, "successor");
  savePatch(successor, patch, readPatch(runsRoot, patch));
  const restored = writerCheckout(successor, workspace, "api", baseHead, patch);
  assert.deepEqual(fs.readFileSync(path.join(restored, "new code", ".file")), binary);
  assert.equal(fs.readFileSync(path.join(restored, "new code", "a.txt"), "utf8"), "working copy");
  assert.equal(fs.existsSync(path.join(restored, "release-reply")), false);
  releaseCleanWriter(runsRoot, workspace, patch);
  assert.equal(fs.existsSync(writer), true);
  fs.writeFileSync(path.join(writer, "owner.txt"), "preserve");
  assert.throws(() => writerCheckout(runsRoot, workspace, "api", baseHead, patch), /changed unexpectedly/);
  assert.equal(fs.readFileSync(path.join(writer, "owner.txt"), "utf8"), "preserve");
  fs.writeFileSync(patchPath(runsRoot, patch), "tampered");
  assert.throws(() => readPatch(runsRoot, patch), /digest/);
  assert.equal(assertCleanBase(workspace), baseHead);
});

test("cleanup requires a verified patch, the original owner and an entirely clean checkout", t => {
  const { workspace, runsRoot, baseHead } = repo(t);
  const writer = writerCheckout(runsRoot, workspace, "clean", baseHead);
  const patch = collectPatch(runsRoot, writer, "clean", baseHead, ["."]);
  const file = patchPath(runsRoot, patch);
  fs.writeFileSync(file, "tampered");
  assert.throws(() => releaseCleanWriter(runsRoot, workspace, patch), /digest/);
  fs.writeFileSync(file, "");
  const ignored = path.join(writer, "precious");
  fs.appendFileSync(path.join(workspace, ".git", "info", "exclude"), "\nprecious\n");
  fs.writeFileSync(ignored, "owner data");
  releaseCleanWriter(runsRoot, workspace, patch);
  assert.equal(fs.readFileSync(ignored, "utf8"), "owner data");
  fs.unlinkSync(ignored);
  const marker = fs.readFileSync(writer + ".owner");
  fs.writeFileSync(writer + ".owner", "different");
  assert.throws(() => releaseCleanWriter(runsRoot, workspace, patch), /identity/);
  fs.writeFileSync(writer + ".owner", marker);
  releaseCleanWriter(runsRoot, workspace, patch);
  assert.equal(fs.existsSync(writer), false);
});

for (const flag of ["assume-unchanged", "skip-worktree"]) test("hidden index edits block base checks, collection and cleanup with " + flag, t => {
  const { workspace, runsRoot, baseHead } = repo(t);
  const writer = writerCheckout(runsRoot, workspace, "hidden", baseHead);
  const saved = collectPatch(runsRoot, writer, "hidden", baseHead, ["."]);
  const mark = cwd => {
    git(cwd, "update-index", "--" + flag, "release-reply");
    fs.writeFileSync(path.join(cwd, "release-reply"), "invisible owner edit");
    assert.equal(git(cwd, "status", "--porcelain"), "");
    return git(cwd, "ls-files", "-v");
  };
  const tags = [mark(workspace), mark(writer)];
  assert.throws(() => assertCleanBase(workspace), /assume-unchanged|skip-worktree/);
  assert.throws(() => collectPatch(runsRoot, writer, "hidden", baseHead, ["."]), /assume-unchanged|skip-worktree/);
  assert.throws(() => releaseCleanWriter(runsRoot, workspace, saved), /assume-unchanged|skip-worktree/);
  assert.deepEqual([workspace, writer].map(cwd => git(cwd, "ls-files", "-v")), tags);
  for (const cwd of [workspace, writer]) assert.equal(fs.readFileSync(path.join(cwd, "release-reply"), "utf8"), "invisible owner edit");
});

test("restored patches retain trailing whitespace and must reproduce the saved digest", t => {
  const { workspace, runsRoot, baseHead } = repo(t);
  git(workspace, "config", "apply.whitespace", "fix");
  const writer = writerCheckout(runsRoot, workspace, "writer", baseHead);
  fs.writeFileSync(path.join(writer, "new.txt"), "keep both spaces  \n");
  const patch = collectPatch(runsRoot, writer, "writer", baseHead, ["."]);
  const restore = name => {
    const dir = path.join(runsRoot, name);
    savePatch(dir, patch, readPatch(runsRoot, patch));
    return writerCheckout(dir, workspace, "writer", baseHead, patch);
  };
  const restored = restore("successor");
  assert.match(fs.readFileSync(path.join(restored, "new.txt"), "utf8"), /^keep both spaces  \r?\n$/);
  fs.appendFileSync(path.join(workspace, ".git", "info", "exclude"), "\nnew.txt\n");
  assert.throws(() => restore("changed-ignore"), /changed unexpectedly|digest/);
});

test("the approved checkout must be clean, unchanged and separate from history", async t => {
  const { root, workspace, ctx, invoke } = repo(t);
  const script = workflowFixture('return agent("editor").ask("check");');
  const input = { ...isolation, script };
  assert.deepEqual(TOOLS.find(tool => tool.name === "workflow_create").inputSchema.properties.isolation.enum, ["worktree"]);
  for (const extra of [{ isolation: "other" }, { sandbox: "read-only" }, { sandbox: "danger-full-access" }, { world_commands: "allow" }]) {
    await assert.rejects(invoke("workflow_create", { ...input, ...extra }), /isolation|worktree/i);
  }
  const denied = await invoke("workflow_create", { ...isolation, script: workflowFixture('return world.run("git", ["status"]);') });
  assert.equal(denied.compiled, false);
  const inside = new Engine(workspace);
  assert.throws(() => inside.createRun({ ...input, name: "inside" }), /outside/);
  const draft = await invoke("workflow_create", { ...input, auto_confirm: true });
  assert.equal(draft.status, "awaiting_confirmation");
  const { run_id, confirmation } = draft;
  await assert.rejects(invoke("workflow_start", { run_id }), /confirmation/);
  const local = path.join(workspace, "my edits");
  fs.writeFileSync(local, "do not remove");
  await assert.rejects(invoke("workflow_start", { run_id, confirmation }), /clean/);
  await assert.rejects(invoke("workflow_create", input), /clean/);
  assert.equal(fs.readFileSync(local, "utf8"), "do not remove");
  git(workspace, "add", ".");
  git(workspace, "commit", "-qm", "owner commit");
  await assert.rejects(invoke("workflow_start", { run_id, confirmation }), /HEAD/);
  assert.equal(ctx.engine.getRun(run_id).meta.status, "awaiting_confirmation");
  assert.deepEqual(readStubCalls(root), []);
});

test("an explicit name cannot alias an anonymous writer checkout", async t => {
  const { root, ctx } = repo(t);
  const script = workflowFixture('agent(); return agent("@1").ask("check");');
  const run = ctx.engine.createRun({ ...isolation, name: "alias", script });
  await run.startExecution();
  assert.equal(run.meta.status, "errored");
  assert.match(run.error.message, /duplicate subagent name/);
  assert.deepEqual(readStubCalls(root), []);
});

test("scope violations are visible locally and readers stay read-only", async t => {
  const { root, workspace, ctx, invoke } = repo(t);
  const script = workflowFixture(`
    await agent("api", { writes: ["new file.txt"] }).ask("WORKTREE_CHANGE");
    return agent("review", { readOnly: true }).ask("review");
  `);
  const { run_id, confirmation } = await invoke("workflow_create", { ...isolation, script });
  await invoke("workflow_start", { run_id, confirmation });
  const run = ctx.engine.getRun(run_id);
  assert.equal(await waitRun(run, undefined, 25000), "completed", JSON.stringify(run.error));
  const [writer, reader] = readStubCalls(root);
  assert.notEqual(writer.cwd, workspace);
  assert.equal(reader.cwd, workspace);
  assert.ok(reader.args.includes("read-only"));
  const [patch] = run.meta.patches;
  assert.deepEqual(patch.files, ["new file.txt", "release-reply"]);
  assert.deepEqual(patch.violations, ["release-reply"]);
  assert.deepEqual(patch.writes, ["new file.txt"]);
  assert.equal(run.snapshot().integration.status, "blocked");
  assert.deepEqual(run.snapshot().integration.files, ["release-reply"]);
  assert.equal((await callTool(ctx, "workflow_apply", { run_id })).isError, true);
  assert.equal(readStubCalls(root).length, 2);
  assert.equal(git(workspace, "status", "--porcelain"), "");
});

test("interrupted writers retain their working files without allowing replay", async t => {
  const { root, workspace, ctx, invoke } = repo(t);
  const script = workflowFixture('return agent("writer").ask("WRITE_THEN_FAIL");');
  const { run_id, confirmation } = await invoke("workflow_create", { ...isolation, script });
  await invoke("workflow_start", { run_id, confirmation });
  const run = ctx.engine.getRun(run_id);
  await waitRun(run, ["errored", "stopped"], 25000);
  assert.equal(run.snapshot().writeOutcome, "unknown");
  const [call] = readStubCalls(root);
  assert.equal(fs.readFileSync(path.join(call.cwd, "oversized.txt"), "utf8").trim(), "edit");
  assert.equal(git(workspace, "status", "--porcelain"), "");
  assert.throws(() => run.resume(), /unknown/);
});

test("a stopped run resumes in the saved worktree after reopening, without repeating settled edits", async t => {
  const { root, workspace, runsRoot, ctx } = repo(t);
  const script = workflowFixture(`
    const writer = agent("writer");
    await writer.ask("WRITE_THEN_WAIT first");
    await hole<string>("gate", "continue?");
    return writer.ask("WRITE_THEN_WAIT second");
  `);
  const run = ctx.engine.createRun({ ...isolation, name: "resumption", script });
  const execution = run.startExecution();
  await waitFor(() => run.meta.status === "waiting_holes", { timeoutMs: 20000 });
  run.stop("restart");
  await execution;
  run.journal.close();
  const reopened = new Engine(workspace, { runsRoot }).getRun(run.id);
  try {
    reopened.resume();
    await waitFor(() => reopened.meta.status === "waiting_holes");
    assert.equal(reopened.fillHole("gate", 'return "ok";').ok, true);
    assert.equal(await waitRun(reopened, undefined, 25000), "completed", JSON.stringify(reopened.error));
    const calls = readStubCalls(root).filter(call => call.prompt.includes("WRITE_THEN_WAIT"));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].cwd, calls[1].cwd);
    assert.equal(reopened.snapshot().replayedAsks, 1);
    assert.match(readPatch(reopened.dir, reopened.meta.patches[0]).toString(), /\+edit\n\+edit/);
  } finally { reopened.journal.close(); }
});

test("amendment restores a compatible patch in a fresh checkout and rerun approves the current base", async t => {
  const { root, workspace, baseHead, ctx, invoke } = repo(t);
  const script = workflowFixture(`
    const writer = agent("writer", { writes: ["writes.txt"] });
    await writer.ask("WRITE_THEN_WAIT first");
  `);
  const { run_id, confirmation } = await invoke("workflow_create", { ...isolation, script });
  await invoke("workflow_start", { run_id, confirmation });
  const original = ctx.engine.getRun(run_id);
  assert.equal(await waitRun(original, undefined, 20000), "completed", JSON.stringify(original.error));
  for (const extra of [{ sandbox: "danger-full-access" }, { world_commands: "allow" }]) {
    await assert.rejects(invoke("workflow_amend", { run_id, ...extra }), /isolation/);
  }
  const input = { run_id, script: script + 'return writer.ask("WRITE_THEN_WAIT second");' };
  const plan = await invoke("workflow_amend", input);
  assert.equal(plan.isolation, "worktree");
  assert.equal(plan.estimate.asks, 3);
  assert.equal(plan.estimate.waves, 3);
  assert.equal(plan.baseHead, baseHead);
  assert.deepEqual(plan.writes[0].paths, ["writes.txt"]);
  const amended = await invoke("workflow_amend", { ...input, confirmation: plan.confirmation });
  const successor = ctx.engine.getRun(amended.run_id);
  assert.equal(await waitRun(successor, undefined, 20000), "completed", JSON.stringify(successor.error));
  assert.deepEqual(successor.meta.forecast, { minutes: 4, tokens: plan.estimate.tokens });
  assert.equal(successor.meta.estimatedUSD, plan.estimate.costUSD);
  const calls = readStubCalls(root).filter(call => call.prompt.includes("WRITE_THEN_WAIT"));
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].cwd, calls[1].cwd);
  assert.equal(successor.snapshot().replayedAsks, 1);
  assert.match(readPatch(successor.dir, successor.meta.patches[0]).toString(), /\+edit\n\+edit/);
  assert.equal(git(workspace, "status", "--porcelain"), "");
  git(workspace, "commit", "--allow-empty", "-qm", "owner commit");
  await assert.rejects(invoke("workflow_amend", { run_id: successor.id, name: "moved" }), /HEAD/);
  const rerun = await invoke("workflow_rerun", { run_id: successor.id });
  assert.equal(rerun.settings.baseHead, git(workspace, "rev-parse", "HEAD"));
  assert.equal(rerun.settings.isolation, "worktree");
  assert.equal(rerun.summary.estimate.tokens, plan.estimate.tokens);
  assert.equal(rerun.status, "awaiting_confirmation");
});

test("isolated forecasts include one optional serial review, also after a server restart", async t => {
  const { workspace, runsRoot, ctx, invoke } = repo(t);
  const script = 'return Promise.all([agent("one").ask("WORKTREE_CHANGE"), agent("two").ask("WRITE_THEN_WAIT")]);';
  const { run_id, summary: { estimate } } = await invoke("workflow_create", {
    ...isolation, script, max_concurrency: 2, max_tokens: 13_000,
  });
  assert.deepEqual(estimate.askRange, { min: 2, max: 3 });
  assert.deepEqual(estimate.waveRange, { min: 1, max: 2 });
  assert.equal(estimate.maxConcurrent, 2);
  assert.equal(estimate.tokens, 18_032);
  assert.equal(estimate.overBudget, true);
  const { forecast } = ctx.engine.getRun(run_id).meta;
  assert.equal(forecast.minutes, 3);
  assert.equal(forecast.tokens, 18_032);
  const unknown = await invoke("workflow_create", { ...isolation, script: 'while (args.more) await agent().ask("a");' });
  assert.deepEqual(unknown.summary.estimate.askRange, { min: 0, max: null });
  assert.equal(unknown.summary.estimate.asks, 2);
  assert.equal(unknown.summary.estimate.waves, 2);
  ctx.engine = new Engine(workspace, { runsRoot, maxActiveAsks: 1 });
  const preview = await invoke("workflow_draft", { run_id });
  ctx.engine.getRun(run_id).journal.close();
  assert.deepEqual(preview.summary.estimate.waveRange, { min: 2, max: 3 });
  assert.equal(preview.summary.estimate.tokens, 18_032);
});

async function isolatedRun(t, name = "change", script = 'return agent("editor").ask("WORKTREE_CHANGE");') {
  const fixture = repo(t);
  const draft = await fixture.invoke("workflow_create", { ...isolation, name, script: workflowFixture(script) });
  const { run_id, confirmation } = draft;
  await fixture.invoke("workflow_start", { run_id, confirmation });
  const run = fixture.ctx.engine.getRun(run_id);
  assert.equal(await waitRun(run, undefined, 28000), "completed", JSON.stringify(run.error));
  const apply = confirmation => callTool(fixture.ctx, "workflow_apply", { run_id, confirmation });
  return { ...fixture, draft, run, apply };
}

test("only the exact approved integration can apply, once, to a clean unchanged checkout", async t => {
  const { root, workspace, baseHead, draft, run, apply } = await isolatedRun(t, "two writers",
    'return Promise.all([agent("one").ask("WORKTREE_CHANGE"), agent("two").ask("WRITE_THEN_WAIT")]);');
  assert.match(JSON.stringify(draft.settings), /verif/i);
  const calls = readStubCalls(root);
  assert.equal(calls.length, 3);
  const review = calls.at(-1);
  assert.ok(review.args.includes("read-only"));
  assert.equal(review.resumed, false);
  assert.notEqual(review.cwd, workspace);
  assert.ok(calls.slice(0, -1).every(c => c.cwd !== review.cwd));
  assert.deepEqual(git(review.cwd, "diff", "--cached", "--name-only", "HEAD").split(/\r?\n/), ["new file.txt", "release-reply", "writes.txt"]);
  const snapshot = run.snapshot();
  assert.equal(snapshot.tokens, 3 * 1234);
  assert.equal(snapshot.integration.status, "approved");
  const previewResult = await apply();
  assert.equal(previewResult.isError, undefined, previewResult.text);
  const preview = JSON.parse(previewResult.text);
  const { confirmation, digest } = preview;
  assert.equal(digest, snapshot.integration.digest);
  assert.equal(preview.baseHead, baseHead);
  assert.equal(preview.workspace, fs.realpathSync(workspace));
  assert.deepEqual(preview.files, ["new file.txt", "release-reply", "writes.txt"]);
  assert.ok(preview.summary);
  assert.match(confirmation, /^[0-9a-f]{64}$/);
  assert.ok(!previewResult.text.includes("new content"));
  const file = patchPath(run.dir, { digest });
  const bytes = fs.readFileSync(file);
  assert.equal(git(workspace, "status", "--porcelain"), "");

  for (const patch of [file, patchPath(run.dir, run.meta.patches[0])]) {
    const data = fs.readFileSync(patch);
    fs.appendFileSync(patch, "changed");
    const result = await apply(confirmation);
    assert.equal(result.isError, true);
    assert.match(result.text, /digest/i);
    assert.equal(git(workspace, "status", "--porcelain"), "");
    fs.writeFileSync(patch, data);
  }
  const edited = path.join(workspace, "release-reply");
  fs.writeFileSync(edited, "user edits");
  const diff = git(workspace, "diff");
  assert.equal((await apply(confirmation)).isError, true);
  assert.equal(git(workspace, "diff"), diff);
  fs.writeFileSync(edited, "ready");
  git(workspace, "commit", "--allow-empty", "-qm", "changed head");
  assert.equal((await apply(confirmation)).isError, true);
  assert.equal(git(workspace, "status", "--porcelain"), "");
  git(workspace, "switch", "--detach", "-q", baseHead);
  const results = await Promise.all([apply(confirmation), apply(confirmation)]);
  assert.equal(results.filter(r => r.isError).length, 1, JSON.stringify(results));
  assert.equal(run.snapshot().integration.status, "applied");
  assert.deepEqual(run.journal.all().filter(e => e.k.startsWith("apply_")).map(e => e.k), ["apply_started", "apply_finished"]);
  assert.equal(fs.existsSync(edited), false);
  assert.equal(fs.readFileSync(path.join(workspace, "new file.txt"), "utf8").trim(), "new content");
  assert.equal(fs.readFileSync(path.join(workspace, "writes.txt"), "utf8").trim(), "edit");
  assert.equal(git(workspace, "rev-parse", "HEAD"), baseHead);
  assert.equal(git(workspace, "diff", "--cached"), "");
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(readStubCalls(root).length, 3);
});

test("rejection blocks a preview and preserves the patch", async t => {
  const { run, workspace, apply } = await isolatedRun(t, "REJECT_ALWAYS");
  const { integration } = run.snapshot();
  assert.equal(integration.status, "rejected");
  assert.match(integration.feedback, /missing tests/);
  assert.equal((await apply()).isError, true);
  assert.equal(git(workspace, "status", "--porcelain"), "");
  assert.ok(fs.existsSync(patchPath(run.dir, integration)));
});

test("confirmed apply refuses a checkout held by a scoped or undeclared writer", async t => {
  const { workspace, ctx, run, apply } = await isolatedRun(t);
  const { confirmation } = JSON.parse((await apply()).text);
  for (const paths of [["release-reply"], undefined]) {
    await ctx.engine.writeQueue.run({ owner: {}, workspace, paths }, () => {}, async (_, start) => {
      start();
      const result = await apply(confirmation);
      assert.equal(result.isError, true, result.text);
      assert.match(result.text, /busy|writer/i);
      assert.equal(git(workspace, "status", "--porcelain"), "");
      assert.equal(run.snapshot().integration.status, "approved");
    });
  }
  assert.equal((await apply(confirmation)).isError, undefined);
  assert.equal(fs.existsSync(path.join(workspace, "release-reply")), false);
});

test("an interrupted apply remains unknown even after restart and manual restoration", async t => {
  const { run, workspace, runsRoot, ctx, apply } = await isolatedRun(t);
  const { confirmation } = JSON.parse((await apply()).text);
  const append = run.journal.append.bind(run.journal);
  run.journal.append = entry => {
    if (entry.k === "apply_finished") throw new Error("storage interrupted");
    append(entry);
  };
  const failed = await apply(confirmation);
  assert.equal(failed.isError, true);
  assert.match(failed.text, /unknown.*check/i);
  assert.equal(fs.existsSync(path.join(workspace, "release-reply")), false);
  assert.equal(run.snapshot().integration.status, "unknown");
  fs.unlinkSync(path.join(workspace, "new file.txt"));
  git(workspace, "restore", "release-reply");
  ctx.engine = new Engine(workspace, { runsRoot });
  const loaded = ctx.engine.getRun(run.id);
  t.after(() => loaded.journal.close());
  assert.equal(loaded.snapshot().integration.status, "unknown");
  for (const token of [confirmation, undefined]) {
    const retry = await apply(token);
    assert.equal(retry.isError, true);
    assert.match(retry.text, /unknown.*check/i);
  }
  assert.equal(git(workspace, "status", "--porcelain"), "");
});

test("confirmation rechecks checkout ownership, original verdict and ignored additions", async t => {
  const { root, workspace, ctx, draft, run, apply } = await isolatedRun(t);
  const { confirmation } = JSON.parse((await apply()).text);
  assert.equal((await apply(draft.confirmation)).isError, true);
  assert.equal((await callTool({ ...ctx }, "workflow_apply", { run_id: run.id, confirmation })).isError, true);
  assert.equal((await callTool(ctx, "workflow_apply", { run_id: run.id, workspace: root, confirmation })).isError, true);
  const release = acquireWorkflowOwner(path.join(workspace, ".git"), "test checkout");
  try { assert.match((await apply(confirmation)).text, /owned by another/i); }
  finally { release(); }

  const file = path.join(run.dir, "journal.jsonl");
  const journal = fs.readFileSync(file, "utf8");
  const edited = journal.replace(String.raw`"approved\":true`, String.raw`"approved\":null`);
  assert.notEqual(journal, edited);
  fs.writeFileSync(file, edited);
  const refused = await apply(confirmation);
  assert.equal(refused.isError, true);
  assert.match(refused.text, /approval/);
  fs.writeFileSync(file, journal);

  fs.appendFileSync(path.join(workspace, ".git", "info", "exclude"), "\nnew file.txt\n");
  fs.writeFileSync(path.join(workspace, "new file.txt"), "my ignored notes");
  const blocked = await apply(confirmation);
  assert.equal(blocked.isError, true);
  assert.match(blocked.text, /git apply --check/);
  assert.equal(fs.readFileSync(path.join(workspace, "new file.txt"), "utf8"), "my ignored notes");
  assert.equal(git(workspace, "status", "--porcelain"), "");
  assert.equal(run.snapshot().integration.status, "approved");

  fs.unlinkSync(path.join(workspace, "new file.txt"));
  const result = await apply(confirmation);
  assert.equal(result.isError, undefined, result.text);
  assert.equal(run.snapshot().integration.status, "applied");
  assert.equal(git(workspace, "diff", "--cached"), "");
});

test("confirmed additions remain verifiable under another writer's ignore rules", async t => {
  const { run, workspace, baseHead, apply } = await isolatedRun(t, "ignore rules",
    'return Promise.all([agent("one").ask("WORKTREE_CHANGE"), agent("two").ask("WORKTREE_IGNORE")]);');
  const { confirmation, digest } = JSON.parse((await apply()).text);
  const data = readPatch(run.dir, { digest });
  const index = path.join(workspace, ".git", "index");
  const original = fs.readFileSync(index);
  const notes = path.join(workspace, "private.log");
  fs.appendFileSync(path.join(workspace, ".git", "info", "exclude"), "\nprivate.log\nrelease-reply\n");
  fs.writeFileSync(notes, "unrelated");
  const result = await apply(confirmation);
  assert.equal(result.isError, undefined, result.text);
  assert.equal(run.snapshot().integration.status, "applied");
  const added = path.join(workspace, "new file.txt");
  assert.equal(fs.readFileSync(added, "utf8").trim(), "new content");
  assert.equal(git(workspace, "check-ignore", "new file.txt"), "new file.txt");
  const removed = path.join(workspace, "release-reply");
  const check = () => worktreeDiff(run.dir, workspace, baseHead, data);
  assert.equal(fs.existsSync(removed), false);
  fs.writeFileSync(removed, "still here");
  assert.throws(check, /--reverse --check/);
  fs.unlinkSync(removed);
  fs.writeFileSync(added, "wrong");
  assert.throws(check, /--reverse --check/);
  fs.unlinkSync(added);
  assert.throws(check, /--reverse --check/);
  assert.equal(fs.readFileSync(notes, "utf8"), "unrelated");
  assert.deepEqual(fs.readFileSync(index), original);
});

test("ignored paths above and below additions block all edits and a late collision cannot report success", async t => {
  const { run, workspace, apply } = await isolatedRun(t, "nested files", 'return agent("writer").ask("WORKTREE_NESTED");');
  const { confirmation } = JSON.parse((await apply()).text);
  const ancestor = path.join(workspace, "dir");
  const descendant = path.join(workspace, "new file.txt", "notes");
  fs.appendFileSync(path.join(workspace, ".git", "info", "exclude"), "\ndir\nnew file.txt/\n");
  fs.mkdirSync(path.dirname(descendant));
  for (const file of [descendant, ancestor]) {
    fs.writeFileSync(file, "important");
    const result = await apply(confirmation);
    assert.equal(result.isError, true, result.text);
    assert.match(result.text, /ignored|git apply --check/i);
    assert.equal(fs.readFileSync(file, "utf8"), "important");
    assert.equal(fs.readFileSync(path.join(workspace, "release-reply"), "utf8"), "ready");
    assert.ok(!run.journal.all().some(e => e.k === "apply_started"));
    fs.unlinkSync(file);
    if (file === descendant) fs.rmdirSync(path.dirname(descendant));
  }

  const append = run.journal.append.bind(run.journal);
  run.journal.append = entry => {
    append(entry);
    if (entry.k === "apply_started") fs.writeFileSync(ancestor, "late change");
  };
  const failed = await apply(confirmation);
  assert.equal(failed.isError, true, failed.text);
  assert.equal(fs.readFileSync(ancestor, "utf8"), "late change");
  assert.equal(run.snapshot().integration.status, "unknown");
});

test("gitlink additions cannot reach the verifier", async t => {
  const { workspace, ctx, baseHead } = repo(t);
  const run = ctx.engine.createRun({ ...isolation, name: "nested", script: workflowFixture("return 1;") });
  const writer = writerCheckout(run.dir, workspace, "writer", baseHead);
  git(writer, "clone", "-q", "--local", workspace, "nested");
  const patch = collectPatch(run.dir, writer, "writer", baseHead, ["."]);
  assert.match(readPatch(run.dir, patch).toString(), /new file mode 160000/);
  run.meta.patches = [patch];
  let reviews = 0;
  await assert.rejects(integrate(run, async () => { reviews++; }), /gitlink|submodule/i);
  assert.equal(reviews, 0);
  assert.equal(git(workspace, "status", "--porcelain"), "");
});

for (const change of ["index during review", "script before review", "script during review"]) {
  test("verification fails closed after changing the " + change, async t => {
    const { workspace, ctx, root } = repo(t);
    const before = change.includes("before");
    const run = ctx.engine.createRun({
      ...isolation, name: "SLOW check",
      script: workflowFixture('return agent("writer").ask("' + (before ? "SLOW " : "") + 'WORKTREE_CHANGE");'),
    });
    const execution = run.startExecution();
    const { cwd } = await waitFor(() => readStubCalls(root)[before ? 0 : 1], { timeoutMs: 20000 });
    if (change.startsWith("index")) git(cwd, "restore", "--staged", "--", ".");
    else fs.writeFileSync(run.meta.scriptPath, "return 42;");
    await execution;
    assert.equal(run.meta.status, "errored", JSON.stringify(run.snapshot().integration));
    assert.match(run.error.message, /script|index|integration/i);
    assert.equal(run.snapshot().integration, undefined);
    assert.equal(readStubCalls(root).length, before ? 1 : 2);
    assert.equal(git(workspace, "status", "--porcelain"), "");
  });
}
