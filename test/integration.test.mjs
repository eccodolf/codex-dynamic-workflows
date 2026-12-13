import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { acquireWorkflowOwner, Engine } from "../dist/engine.js";
import { integrate } from "../dist/integration.js";
import { callTool } from "../dist/tools.js";
import { collectPatch, patchPath, readPatch, writerCheckout, worktreeDiff } from "../dist/worktrees.js";
import { readStubCalls, waitFor, waitRun, workflowFixture } from "./helpers.mjs";
import { git, isolation, repo } from "./worktree-fixture.mjs";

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
