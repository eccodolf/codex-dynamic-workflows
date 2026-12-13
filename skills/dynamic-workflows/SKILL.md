---
name: dynamic-workflows
description: "Use when writing, debugging, or resubmitting a dynamic-workflow script for the workflow_create tool: choosing subagent topology, typing subagent results, fanning out over files or git, gating loops on world.run commands, testing pieces with workflow_eval_snippet, planner-reviewer loops, confirming findings before reporting them, leaving typed holes to fill mid-run, and handling escalations."
---

# Writing dynamic workflows

This skill is the authoring contract for `workflow_create`. It covers what a script may
contain, how subagent topology is chosen, and what each tool takes. `workflow_create`,
`workflow_amend`, `workflow_fill_hole` and `workflow_save` expect you to have read this
before writing a script.

A **dynamic workflow** is a TypeScript script that orchestrates multiple Codex subagents
with plain control flow — loops, conditionals, fan-out — and typed intermediate results.
Each subagent is a full `codex exec` session with its own context; asks on the same
subagent resume that session, so a subagent asked again keeps what it learned. The script
runs in the background, journals every settled step, and can be resumed, amended, and
grown through holes while it runs.

**Always pass the caller's absolute project directory as `workspace`** to
`workflow_create`, `workflow_eval_snippet`, `workflow_save` and `workflow_list_saved`.
Use the working directory of the calling Codex session, never the plugin/skill path.
Relative script/fill paths, files and commands resolve against that workspace; amend
inherits the original run's workspace. New run history lives outside the versioned
plugin cache under `CODEX_HOME/dynamic-workflows/runs` (or `CODEX_WF_DATA_DIR/runs`).
Legacy history is read-only: view it, but do not try to resume, amend or relocate it.

## 1. When a workflow is the right tool

| The request | The tool |
| --- | --- |
| The user asks for a workflow from a goal | `workflow_plan` for an automatic draft with independent verification |
| The task requires custom gates, loops, tools or a saved definition | `workflow_create` |
| One delegated thing, or a few independent lookups | do it yourself in this session |
| Anything else | do it yourself |

For a generated plan pass `workspace`, `task` and any independent scopes as
`items`. Let the planner choose between mapreduce, pipeline, adversarial,
consensus, treesearch and hybrid, or specify the requested `strategy`.
An explicit strategy always wins. Automatic selection prioritizes voting
and comparison over edits across multiple scopes. Show the reason from
`summary.plan.reason` when available.
Keep the default read-only mode for analysis. Use workspace-write only for
requested edits. Show the stages, script, permissions, token estimate, time
and reference cost before launch. The USD figure assumes GPT-5.4 API rates.
Show `summary.estimate.askRange` and `waveRange` for plans and custom scripts.
Describe wave counts as optimistic. Calls on one agent run serially.
If `max` is null, say the upper bound is unknown. Use `basis` to explain the
numeric estimate. Even when `overBudget` is false, actual usage may exceed
the cap. Review the refreshed estimate after draft changes or amendments.
When `summary.estimate.historical` is present, show its sample count,
`p50Ms` and `p50Tokens`. Include `p90Ms` and `p90Tokens` when available.
Otherwise show the static estimate. Keep USD labelled as a reference amount.
Use the saved forecast in the monitors to compare with the actual run.
Keep `max_verification_rounds` at `1` unless the user wants a revision after
rejection. At `2`, show the two possible extra turns in the draft estimate.
The same author receives the feedback once and a fresh read-only verifier
checks the revision. Empty feedback or a second rejection ends the run.
Pass the approved draft's confirmation to `workflow_start`. Check each
`verification` report and surface any rejected result and remaining changes.

Only an explicit user request starts a workflow. Use a conditional branch, a loop,
or parallel work to model an actual dependency in the task. For a sequence of steps
with one path, handle the task directly in the current session.

## 2. The script surface

```ts
// Types you declare are the contract subagents read. JSDoc on properties is what the
// subagent actually sees — write it, every time your control flow branches on the answer.
interface Finding {
  /** Workspace-relative path with a line, e.g. "src/a.ts:42". */
  path: string;
  /** One sentence: what is wrong, not how to fix it. */
  problem: string;
  /** How much it matters. Reserve "high" for data loss or a crash. */
  severity: "low" | "medium" | "high";
}

phase("Review each changed file");              // named stage — the user reads these
const paths = await git.changedFiles("origin/main");
const reviews = await Promise.all(
  paths.map((p) => agent(`reviewer-${p}`).ask<Finding>(`Review ${p}. Do not edit files.`)),
);

phase("Check that the tests still pass");       // world.run is the deterministic gate
const check = await world.run("npm", ["test"]);
if (check.exitCode !== 0) {
  const fixer = agent("fixer");
  await fixer.ask(`The suite failed:\n${check.stderr}\nFix the failures.`);
}
log(`reviewed ${reviews.length} files`);        // narration for the human watching
report({ found: reviews.length });              // delivered even if the run later dies
await artifact.markdown("report", "# …", { title: "Review report", primary: true });
return { conclusion: "…", findings: reviews };  // the handoff you retell to the user
```

Rules the compiler enforces:

- **No clock, no randomness, no direct filesystem.** `Date`, `Math.random`, `fetch`, `fs`,
  `process` reject at compile time — a replayed run must be deterministic. The world comes
  in through `files.glob/read/grep`, `git.changedFiles`, and `world.run`.
- **`world.run` command names are string literals**; values go into the args array. The
  command set is what the user confirms before the run starts.
- **Subagent names are unique.** One fixed name inside a fan-out is a duplicate — write
  `` agent(`reviewer-${p}`) ``. Anonymous `agent()` is always safe.
- Declare each writer's project-relative files or directories with
  `agent("client", { writes: ["src/client", "test/client.test.ts"] })`.
  Show `summary.writes` when reviewing the draft. A `null` path list is computed
  at runtime. Overlapping writers in the same engine and checkout wait before
  taking a model slot. In a workflow with declarations, an undeclared writer
  or `world.run` reserves the entire checkout. Snippet commands also wait for
  declared writes. Use `readOnly: true` for readers.
  Declarations schedule turns only. They grant no permissions or isolation.
- To isolate authors, use `workflow_create` with `isolation: "worktree"` and
  `sandbox: "workspace-write"` at a clean Git root. Declare each author's
  `writes`. Show the exact script, `settings.baseHead` and `summary.writes`
  before requesting approval and passing the draft confirmation to
  `workflow_start`. Each writer gets a detached checkout. `world.run` is
  disabled. Script readers see the original project. Explain before starting
  that a nonempty combined patch gets an extra independent read-only review
  charged to the workflow budget in a separate integration worktree.
  The upper and numeric estimates include this optional final turn.
  Inspect `workflow_status.patches` for local paths, digests and violations.
  Keep patches private and preserve any failed writer's checkout for review.
- Check `workflow_status.integration` before proposing application. Report
  blocked paths, conflicts or rejection to the owner. Submodule changes are
  unsupported. Preserve ignored files obstructing target paths. For an approved result,
  call `workflow_apply({ run_id })` and show the project, base, files, summary,
  digest and feedback. Only after separate owner approval repeat the call
  with that preview's `confirmation` in the same session. When the caller
  root is unknown, pass the same absolute `workspace` on both calls. Consent to
  start workflows never covers application. If a writer holds the checkout,
  wait for it to finish and review the checkout again. Leave changes unstaged. If the
  outcome is `unknown`, compare local edits and new files with the retained
  patch and report what you found. Never retry automatically.
- **`ask<T>` takes a named interface, type alias, or primitive** (`string`, `number`, `boolean`), never an inline object literal.
- Phases and holes have literal names, unique among themselves.
- Caps **reject rather than truncate**: narrow the glob instead of fanning out over a
  partial view.

## 3. Topology: fresh subagent per item, or one shared?

For a `treesearch` elimination tournament, pass the absolute path to
[`examples/tournament.ts`](../../examples/tournament.ts) to `workflow_create`
with `args.task` and at least two alternatives in `args.items`. Keep their
order stable for replay. Read-only judges compare adjacent proposals in
parallel under one rubric. Check the `bracket` reports for decisions and
byes, then the independent `verification` report. The generated `treesearch`
plan still uses scores.

Every `agent()` call is a new session; sharing means sharing the *variable*:

```ts
// Independent: each judge sees only its own item. Runs concurrently.
items.map((i) => agent(`judge-${i.id}`).ask<Verdict>(`Judge ${i.id}`));

// Calibrated: one session sees every item in sequence, so later verdicts stay consistent
// with earlier ones. Await each ask: concurrent calls on one handle are not FIFO.
const judge = agent("judge", { system: "You rank consistently across a whole batch." });
const verdicts: Verdict[] = [];
for (const i of items) verdicts.push(await judge.ask<Verdict>(`Judge ${i.id}`));
```

Loops are bounded, with feedback carried forward:

```ts
let feedback = "none";
for (let round = 0; round < 5; round++) {
  const plan = await planner.ask<Plan>(`Plan the fix. Previous critique: ${feedback}`);
  const review = await reviewer.ask<Review>(`What would break this plan: ${JSON.stringify(plan)}`);
  if (review.approved) { await world.run("npm", ["test"]); return plan; }
  feedback = review.feedback;
}
```

Reuse the same subagents across rounds — an asked-again subagent keeps its context, so
round five is cheap. Fresh eyes still matter: put the final draft in front of a reviewer
that has never seen an earlier round.

**Model routing lives in one table.** When different subagents deserve different models,
route them through a single table — never scatter ids across asks:

```ts
const ROUTES = { judge: "gpt-5.4-mini", builder: "gpt-5.5" } as const;
interface Kind { kind: keyof typeof ROUTES }
// a one-turn judge or scout fits the mini tier; the heavy builder gets the flagship
const verdict = await agent(`judge-${i}`, { model: model(kind, ROUTES) }).ask<Verdict>(`Judge ${i}`);
```

- Check `workflow_list_models` first: it reads codex's own local model registry for free
  and marks the config default — those slugs are exactly what `model()` and `-m` accept.
  At the time of writing, `gpt-5.4-mini` is the documented fit for subagent workloads
  and heavier work goes on the flagship tier.
- Use only models the user named, or the registry default; never invent slugs — a typo
  that clears the compiler still fails on its first ask with codex's own error.
- `workflow_create` cross-checks the script's routed ids against the registry and lists
  unknown ones in the summary before anything runs.

## 4. Pipelines: join only where the next step needs every item

`Promise.all` is a barrier. Chain stages per item inside one fan-out and join once:

```ts
const confirmed = (
  await Promise.all(
    paths.map(async (p) => {
      const review = await agent(`reviewer-${p}`).ask<Review>(`Review ${p}`);
      return Promise.all(
        review.findings.map((f, i) =>
          agent(`confirmer-${p}-${i}`).ask<Confirmation>(`Reproduce from evidence alone: ${JSON.stringify(f)}`)),
      );
    }),
  )
).flat();
```

For a pool of workers serving a stage while items are still arriving, use a channel
between stages, one `future` per stage, close in a `finally`:

```ts
const facts = channel<Fact>("facts");
const research = future(async () => {
  try {
    await Promise.all(angles.map((a) => agent(`researcher-${a}`).ask<Research>(`Research ${a}.`).then((r) => { for (const f of r.facts) facts.send(f); })));
  } finally {
    facts.close(); // the producer side owns the close
  }
});
const verify = future(async () => {
  const verifier = agent("verifier");
  for await (const fact of facts) {
    const verdict = await verifier.ask<Verdict>(`Does this hold? ${JSON.stringify(fact)}`);
    if (verdict.holds) report(fact);
  }
});
await Promise.all([research, verify]);
```

A channel nobody closes fails the run as `ChannelDeadlock`.

## 5. Verify, report, deliver

- **Verify in proportion to what a wrong claim costs.** Each finding the user will act on
  gets an independent confirmer — a second subagent that reproduces it from the evidence
  alone, or a `world.run` when a command can decide. The finder never confirms its own
  finding. A finding that fails confirmation is kept and labelled `unconfirmed`, never
  silently dropped.
- **Publish a live dashboard when there is a measured number to watch.** Declare
  `await artifact.chart("perf", { title: "Latency", x: { field: "round" }, y: { field: "ms" } })`
  once, then `report({ round, ms }, "perf")` as observations land. The tag is the chart
  id; definitions and points survive reload and report replay is deduplicated. Invalid
  point records are counted in the dashboard rather than fabricated. Static
  `{ points: [{ label, value }] }` charts are still supported.
- **`report(...)` as you go.** Reported items are delivered with the completion of the run
  even when it later errors — an array accumulated for the `return` is what a failure on
  the last task loses.
- **Return the report shape:**

```ts
interface WorkflowReport {
  /** Two or three sentences answering what the user asked for. */
  conclusion: string;
  findings: { path: string; problem: string; evidence: string; status: "verified" | "unconfirmed"; severity: "low" | "medium" | "high" }[];
  /** What the run checked and how: commands run, files covered. */
  verified: string[];
  /** What the run did not look at or could not check, and why. */
  notCovered: string[];
}
```

- **Publish the deliverable** with `artifact.markdown` / `artifact.file` — that is what
  the user opens; the `return` is what you retell.

## 6. Holes: growing the workflow as the run learns

`hole<T>()` is where knowing stops. Write the part you are sure of, end it in a hole, and
the findings write the rest:

```ts
const survey = await agent("scout").ask<Survey>("List the top-level directories.");
return await hole<Guide>("Step 1: decide the guide's shape", `Survey: ${JSON.stringify(survey.dirs)}`);
```

The run parks at the hole and tells you. Fill it with **statements** — no `hole()` call,
no arrow — compiled where the hole stands, seeing every binding declared before it:

```
workflow_fill_hole { run_id, hole: "Step 1: decide the guide's shape",
  script: 'phase("Draft chapters in parallel"); const drafts = await Promise.all(…); return await hole<Guide>("Step 2: …", "…");' }
```

A fill may end in the next tail hole. Spend holes on *shape* (which stages come next),
never on *answers* (a value the script already knows how to consume is a subagent ask).
The run replays after a fill: settled steps come from the journal at zero cost.

## 7. Escalations: when a subagent asks you a question

A subagent blocked on something only the run's owner can answer replies with
`{"escalate": true, "question": "…", "evidence": "…"}`. Only that one ask parks; the rest
of the run keeps going. Answer with `workflow_answer_question`. For text asks
the answer becomes the result verbatim. Structured asks send the clarification
back to the agent and validate the resulting JSON against the original contract.
Use `workflow_amend` when the script itself needs a correction.

## 8. After you submit

- **Show the local viewer link** from `workflow_view { run_id }` before a prepared run
  starts. In Codex CLI, the trusted Dynamic Workflows Dashboard hook displays the link from `workflow_start`.
  If the hook has not displayed a link, show it in a user-facing message before the
  first `workflow_wait`. This includes automatic starts.
  Follow [the CLI launch steps](../workflow/SKILL.md#новый-запуск) for the active run ID.
  The viewer automatically exposes per-ask
  queue/process/question/retry states and public CLI output, plus the phase dependency
  graph and optional metric charts, without granting execution controls. No chart is
  needed to see agents work. Treat `unknown` as unconfirmed, not running; quiet time
  and an SSE connection are not proof of model progress. The compiler
  derives dependencies from supported data/control flow, not phase source order;
  surface graph warnings about opaque calls or mutations. Treat the link as a private
  session capability and do not publish it outside the user's local session.

- In the web viewer and `workflow_inspect`, **План** shows inferred dependencies
  and **Факт** shows recorded transitions. Select a loop pass to see its requests.
  The web viewer and fullscreen Desktop filter the attempt timeline with that
  same selection. Queue and work intervals share one clock. Overlap counts once
  toward elapsed time. Missing bars mean no measured interval. Selecting a row
  also filters web output to that attempt. In `workflow_inspect`, a request
  marked `replayed: true` reused a saved answer. Its attempt count refers to
  earlier executions. The spend summary covers the whole
  run. Keep its USD plan estimate separate from measured tokens.
  Desktop uses opaque IDs and limits the snapshot to 16 phases, 48 requests and
  128 visits. Check `timelineTruncated` before drawing conclusions about missing
  steps. Older runs can lack visit links. Never infer a transition from timing.

- `workflow_create` compiles first. **Diagnostics mean nothing ran** — they name the draft
  file; `Edit` that file and resubmit with `path` instead of pasting the script again.
- The user confirms the run (phases + the command set) before `workflow_start`. Do not
  start without their approval unless they explicitly pre-approved this exact script
  (`auto_confirm`).
- After start, loop `workflow_wait` — it returns on every change (status, new hole, new
  question) or after its timeout with `timedOut: true`, and carries a full snapshot.
  For repeated phases, match `monitor.agents[].visitId` to the current
  `phaseInstances[].visitId`. Read `loopPath` from outermost to innermost.
  Check `historical`, `branchId` and `exitReason` before describing a retry.
  Leave missing branch and visit information unknown on older runs.
  Match `monitor.attempts` by `executionId`, `askId` and `attempt`. The optional
  `queuedMs`, `startMs` and `endMs` are offsets from the original run start.
  Read totals from `usageBreakdown` and its `byPhase`, `byVisit` and `byModel`
  groups. Cached input is included. Replaying a saved answer adds no attempt
  or cost. Check `timelineTruncated` before using the compact `workflow_inspect`
  rows to explain individual attempts.
  The snapshot's `liveLog` names `<run>/live.log`: every phase, `log` line, settled ask
  (with its token cost) and status lands there, timestamped. Tell the user they can
  `tail -f` it to watch the run with their own eyes.
- When the user requests a pause, call `workflow_pause({ run_id })`. Active work
  finishes while `pauseState` is `pausing`. Once `paused`, report outstanding
  questions and holes and wait for the user. Both states hold new asks,
  retries and `world.run` commands, including after a reconnect, clarification,
  hole fill or approved amendment. Only `workflow_resume({ run_id })` releases
  a live queue in place. The panel's display pause only freezes updates.
  Use `workflow_stop` to cancel work, including a scheduled quota retry.
- If the engine process restarts (Codex was closed), a run left `running` is interrupted:
  `workflow_resume` replays it from the journal. An escalation that was waiting when the
  process died is re-parked under its original id — it does not cost another ask.
- When `writeOutcome` is `"unknown"`, a writable agent may already have changed files.
  This includes stopping a writable ask before a typed correction settles.
  Check for a surviving worker, inspect the diff and verify external effects with the
  owner. Resume and amendment are blocked. Use `workflow_stop` if still running.
  After review, prepare a fresh draft with `workflow_rerun` only if repeating the
  whole script is safe. Otherwise prepare a revised draft with `workflow_create`.
  Show the draft and obtain explicit approval before starting.
- Resolve a writable agent's clarification in the original run before amending.
  If the run stopped while waiting, resume it to reopen the same question.
  If the token budget prevents completion, verify the edits and external effects
  with the owner. Use `workflow_create` with a higher `max_tokens` for the
  remaining work only. Include the clarification and omit completed edits.
- Terminal states: `completed` · `errored` (the script failed — fix it and
  `workflow_amend`) · `stopped` (`workflow_resume`, or amend) · `superseded` (an amendment
  replaced it — read the successor).
- **Revising an existing run.** Call `workflow_amend` or `workflow_fill_hole` to prepare a preview.
  Show the proposed changes, commands and settings to the user. After approval, repeat the
  same call with the returned `confirmation`. A confirmed amendment starts a new run that
  imports the old one's finished work: anything you did not touch settles from the
  journal at no cost. The cache hits when subagent names stay the same and ask texts stay
  byte-identical — so keep tunable constants out of ask text.
- `workflow_eval_snippet` is the test bench: `files.*`, `git.*`, `world.run` and `log`
  only, no agents. Check what a glob returns or how a command's output parses before it
  goes into the script.
- Typed replies are validated against the declared interface's fields (missing required
  fields trigger the corrective retry, then a hard error naming them) — so declare
  exactly the fields your control flow branches on, and no more.
- A stalled subagent turn is killed after 30 minutes without progress. Only read-only
  turns automatically retry a stall or transient connection failure, at most once.
- The snapshot carries a per-agent cost breakdown (`agents`, with cached-token share)
  and a per-phase timeline (`phasesTimeline`) — quote them when the user asks what a run
  cost or where the time went.
- The user can cap a run's total spend with `max_tokens` on `workflow_create`. When the
  cap is exceeded the run stops as `budget_exceeded` (reported items survive); continue
  by amending with a higher `max_tokens` — settled work replays free. Suggest the cap
  when the user mentions a budget.
- Save a workflow the user wants to keep with `workflow_save` (ask first — it writes into
  their repository); run it later by name via `workflow_create` with `saved`.
