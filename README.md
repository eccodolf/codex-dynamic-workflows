# codex-dynamic-workflows

Dynamic workflows for the Codex CLI — orchestrated multi-subagent pipelines written as
TypeScript scripts, in the spirit of ZCode's dynamic workflows.

A **dynamic workflow** is a script that orchestrates multiple Codex subagents with plain
control flow — loops, conditionals, fan-out, channels — and typed intermediate results:

```ts
interface Finding {
  /** Workspace-relative path with a line, e.g. "src/a.ts:42". */
  path: string;
  /** One sentence: what is wrong. */
  problem: string;
}

phase("Review each changed file");
const paths = await files.glob("src/**/*.ts");
const reviews = await Promise.all(
  paths.map((p) => agent(`reviewer-${p}`).ask<Finding>(`Review ${p}. Do not edit files.`)),
);

phase("Check that the tests still pass");
const check = await world.run("npm", ["test"]);
report({ reviewed: reviews.length, suiteGreen: check.exitCode === 0 });
return { conclusion: `Reviewed ${reviews.length} files.`, findings: reviews };
```

## What the plugin gives Codex

| Capability | How |
| --- | --- |
| **Subagents as real sessions** | every `agent()` is a `codex exec` session; asks on the same subagent resume that session, so context accumulates |
| **Typed results, validated** | `ask<T>()` — the declared interface (with its JSDoc) becomes the subagent's JSON contract; the reply is checked against the declared fields, with one corrective retry, then a hard error naming the missing fields |
| **Background runs** | `workflow_create` → confirm with the user → `workflow_start`; the run executes in the engine, Codex loops `workflow_wait` |
| **Journals & replay** | every settled step lands in `<run>/journal.jsonl`; resume/amend replay finished work at zero token cost — an interrupted run (engine process restarted) resumes, and an escalation that was waiting is re-parked under its original id without a new dispatch |
| **Human-visible progress** | `<run>/live.log` — every phase, log line, settled ask with token cost, and status transition, timestamped: `tail -f` it while the run works |
| **Amend, don't restart** | `workflow_amend` starts a successor run importing the old run's cache — unchanged asks (same name + byte-identical prompt) settle from the journal |
| **Holes** | `hole<T>()` parks the run mid-script; `workflow_fill_hole` splices statements in WHERE THE HOLE STANDS and replays |
| **Escalations** | a blocked subagent replies `{"escalate": true, "question": …}`; only that ask parks; `workflow_answer_question` delivers the answer verbatim |
| **Deterministic gates** | `world.run(cmd, args)` — exit code is a value; the command set is fixed at compile time and confirmed by the user |
| **Pipelines** | `Promise.all` fan-out, per-item chaining, `channel<T>()` between stages (with `ChannelDeadlock` detection), bounded loops |
| **Determinism** | no clock, no randomness, no direct filesystem in scripts — everything replays |
| **Saved workflows** | `workflow_save` / `workflow_list_saved`, project scope shadows global |
| **Snippet bench** | `workflow_eval_snippet` — test a glob, a parser, or a gate against the real repo before committing it to a run |
| **Runtime hardening** | realm-local facade wrappers and cloned return values provide defense in depth; `node:vm` is not a security boundary and must not run untrusted workflow code |
| **Stall-proof asks** | a subagent turn that produces nothing for 30 minutes is killed (process tree, not just the wrapper) and retried once before the run hears about it |
| **Cost visibility & caps** | per-subagent token breakdown (with cached share) and a per-phase timeline of asks/world.runs in every snapshot; `artifact.chart` publishes rendered charts; `max_tokens` caps a run's total spend — over budget it stops as `budget_exceeded`, and an amend with a higher cap continues from the journal |
| **Model routing** | one typed table per script: `agent(n, { model: model(kind, ROUTES) })` — the key must exist in the table (compile error otherwise), ids are cross-checked against codex's own local model registry (read for free from `~/.codex/models_cache.json` via `workflow_list_models`), and each ask journals which model actually ran |

## Install

```bash
git clone <this repo> && cd codex-dynamic-workflows
npm install
npm run build
node install.mjs          # registers the MCP server in ~/.codex/config.toml
                          # and installs both workflow skills into CODEX_HOME/skills
# node install.mjs --remove   to uninstall
```

Restart Codex afterwards. The plugin also ships `plugin.json` + `mcp.json`
(Agent Plugins format) for marketplace/desktop distribution.

### Tool approvals (verified against a live session)

Codex gates MCP tool calls behind its own approval. Workflow tools can execute code;
auto-approving them grants that capability to the calling session. Use it only for
trusted scripts. In non-interactive `codex exec` an unapproved call is **blocked outright**
(`MCP tool call requires approval, but approval policy is never`). Two ways out, both
verified with a live two-tool session (`workflow_create` → `workflow_wait`):

- one-off: run `codex exec --approve-for-me …` (cannot be combined with `--sandbox`);
- durable: auto-approve this server's tools in `~/.codex/config.toml`:

```toml
# marketplace install:
[plugins."codex-dynamic-workflows@eccodolf".mcp_servers.dynamic-workflows]
default_tools_approval_mode = "approve"

# standalone install (install.mjs writes this for you):
[mcp_servers.dynamic-workflows]
default_tools_approval_mode = "approve"
```

Requirements: Node ≥ 20, a signed-in `codex` CLI on PATH (set `CODEX_BIN` to point at a
specific binary). Subagent sessions run with `--sandbox workspace-write` by default;
override per run via `workflow_create`'s `sandbox` field.

## Explicit entry and live viewer

Invoke **`$workflow`**, or select **Workflow** in `/skills`. The small entry skill loads
`dynamic-workflows` when a script needs to be authored. No native `/workflow` command
or Codex fork is required.

Try `$workflow Review the changes in this project without editing files`. Codex shows
the plan and asks for confirmation. Use `$workflow Show recent runs for this project`
or `$workflow Open the result of <run name>` to find past work.

`workflow_view { run_id }` returns a private `http://127.0.0.1:...` link. The run
overview surfaces pending questions, errors, and the final result with its primary
artifact. Filter agent requests by status, name, or phase, then inspect their public
output. You can pause display, toggle follow, and copy filtered output.
The workspace and verified CLI version are visible. Final results, ordinary `report()`
items and artifact paths have their own section; generated HTML is never executed.
The planned/live dependency graph and report-backed metric charts remain available.
The viewer is read-only: execution, approvals, holes and questions stay in Codex.
It starts lazily, binds only to loopback, rejects foreign Host/Origin and write requests,
and authenticates data/SSE endpoints with a per-session token. Do not publish the link;
after restarting the MCP server, request a new one.

The compiler follows plain variable flow, awaited operations, futures, joins, branches,
loop feedback and channel streams. Independent siblings are not linked by source order.
Container mutation and opaque flow produce graph warnings rather than guessed edges;
the graph is a conservative analysis of the supported DSL, not a JavaScript proof.
Runtime effects carry lexical phase stamps so interleaved futures stay in their own
phase. The existing `phasesTimeline` remains available alongside `phaseGraph`.

Automatic agent telemetry does **not** require `artifact.chart` or tagged reports.
Every ask gets queue/start/process/question/retry/terminal states in `snapshot.monitor`,
including the observed PID, CLI version, requested model, lexical phase and time of the
last public CLI event. A reloaded active record is `unknown`, not proof of a live process.
Usage remains unknown until the CLI reports it. Quiet time is not fabricated progress.

Public messages, commands/output, stderr, file-change summaries, tool names, plans and
errors are streamed from `codex exec --json`; reasoning and unknown payloads are omitted.
This is available-event streaming, not a promise of token-by-token output. Authenticated
read-only `/api/output` pages use an ask filter and a numeric cursor; SSE snapshots carry
only the cursor/compact metadata, not the console history. Output events do not wake the
workflow controller on every chunk. The journal retains up to 2000 events / 2 MiB in
memory and compacts the on-disk log at 4 MiB; individual text records are limited to
16,384 characters (CLI event text: 16 KiB), and the last 500 ask cards are retained. Truncation and recording errors are
explicit. Telemetry write failures do not fail agent work. Legacy journals provide saved
final answers only, without invented live history or timestamps. New workflow outcomes
are persisted so a completed run's final result remains visible after an engine restart.

Declare a custom streaming chart when there is a measured metric to watch:

```ts
await artifact.chart("latency", {
  title: "Latency by round",
  x: { field: "round", label: "Round" },
  y: { field: "ms", label: "ms" },
  maxPoints: 2000,
});
report({ round: 1, ms: measuredLatency }, "latency");
```

The tag is the chart id. Definitions and report identities are journaled; hole replay
and reload do not duplicate points. Reports published before their definition are
projected when the chart is registered. Invalid records remain in reports and are
counted as skipped chart points. The live view supports line/bar charts and a bounded
window (`maxPoints`: 1–10000, default 2000). Static `{ points: [...] }` charts remain
supported; their downloadable Markdown fallback is retained.

### Which Codex CLI runs the agents

On Windows, PowerShell's `codex.ps1` and a shell-free Node spawn can resolve different
installations. The driver prefers the installed npm `@openai/codex` bootstrap over a
separate desktop `codex.exe`, and starts it with Node plus an explicit argument array
(`shell: false`). It checks the **same launcher's actual `--version`** once per execution
and exposes `codexRuntime` in run metadata/snapshots and `live.log`.

`npm install -g --verbose @openai/codex` updates the package at that stable bootstrap
path; new runs resolve and check it again. No CLI version is hardcoded. Running
processes are not replaced. An explicit `CODEX_BIN` wins (absolute executable, `.cmd`
or JavaScript entry; a standard npm `.ps1` shim can also be unwrapped). Updating a
different desktop installation does not update the npm installation and vice versa.

### Project workspace and durable history

Pass the calling Codex session's absolute project directory as `workspace` to
`workflow_create`, `workflow_eval_snippet`, `workflow_save` and `workflow_list_saved`.
The entry skill does this explicitly. A single advertised MCP file root can supply
it; multiple roots are never guessed. `CODEX_WF_ROOT` remains an explicit default.
An unknown caller root is rejected instead of writing into the plugin directory.
Relative source/fill paths, `files.*`, commands and subagents use the selected project;
amendments inherit the original workspace.

New MCP run data is stored in `CODEX_HOME/dynamic-workflows/runs` (default
`~/.codex/dynamic-workflows/runs`), or `CODEX_WF_DATA_DIR/runs` when overridden.
Updating the plugin no longer hides runs in a new version cache. Saved definitions
and drafts remain project-scoped. Existing project-local history and immediate
version-sibling caches of this plugin are available read-only: nothing is moved,
rewritten, resumed or amended. The viewer marks such runs as legacy history.

## The tool surface

`workflow_create` · `workflow_start` · `workflow_status` · `workflow_view` · `workflow_wait` ·
`workflow_stop` · `workflow_resume` · `workflow_amend` · `workflow_fill_hole` ·
`workflow_answer_question` · `workflow_eval_snippet` · `workflow_save` ·
`workflow_list_saved` · `workflow_list_models` · `workflow_list_runs`

The authoring contract Codex reads lives in [`skills/dynamic-workflows/SKILL.md`](skills/dynamic-workflows/SKILL.md).

## Layout

```
src/
  facade.ts     the ambient DSL the scripts are typechecked against
  compiler.ts   AST analysis + strict tsc diagnostics (literal commands, name rules, …)
  transform.ts  hole splicing, ask<T> rewriting, transpile to sandbox JS
  engine.ts     run lifecycle, vm sandbox, journal replay, holes, questions, channels
  subagent.ts   the codex exec bridge (spawn / resume / --output-last-message)
  world.ts      files.*, git.changedFiles, world.run with caps
  journal.ts    append-only JSONL journal + cache import
  store.ts      saved workflows, drafts
  tools.ts      MCP tool schemas and dispatch
  index.ts      MCP stdio server
```

## Development

```bash
npm test                  # build + full suite: unit, engine, tools, and a JSON-RPC server E2E
node scripts/release.mjs  # bump version, rebuild, test, commit, push (cache is version-keyed)
```

The tests run against a deterministic `codex exec` stub (no tokens spent), assert
replay/cache behavior by counting stub invocations, and enforce ≥95% line coverage.
CI runs the suite and a bundle smoke test (the committed `dist/` must boot from a clean
checkout with no `node_modules`) on ubuntu and windows.

## Status & scope

The plugin includes dependency graphs, a read-only loopback SSE viewer, replay-safe
report projections, model routing and an explicit workflow entry skill. Backend tests
and a clean-checkout bundle E2E run on Ubuntu/Windows with Node 22/24. Browser checks
cover desktop/mobile layout, live updates, safe text labels, pause/resume and reconnect.

Remaining limitations: graph analysis is conservative and reports ambiguous flow;
`node:vm` is defense in depth, not an isolation boundary for untrusted code. Token
budgets are observed after completed asks, not hard prepaid spending quotas; model
pricing estimates and native Codex graphical panels are not provided. Broader runtime
correctness work (same-agent FIFO, cancellation and deeper typed validation) is outside
this observability release.
