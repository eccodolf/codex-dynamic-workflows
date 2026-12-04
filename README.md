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
| **Journals & replay** | every settled step lands in `.codex-workflow/runs/<id>/journal.jsonl`; resume/amend replay finished work at zero token cost — an interrupted run (engine process restarted) resumes, and an escalation that was waiting is re-parked under its original id without a new dispatch |
| **Human-visible progress** | `<run>/live.log` — every phase, log line, settled ask with token cost, and status transition, timestamped: `tail -f` it while the run works |
| **Amend, don't restart** | `workflow_amend` starts a successor run importing the old run's cache — unchanged asks (same name + byte-identical prompt) settle from the journal |
| **Holes** | `hole<T>()` parks the run mid-script; `workflow_fill_hole` splices statements in WHERE THE HOLE STANDS and replays |
| **Escalations** | a blocked subagent replies `{"escalate": true, "question": …}`; only that ask parks; `workflow_answer_question` delivers the answer verbatim |
| **Deterministic gates** | `world.run(cmd, args)` — exit code is a value; the command set is fixed at compile time and confirmed by the user |
| **Pipelines** | `Promise.all` fan-out, per-item chaining, `channel<T>()` between stages (with `ChannelDeadlock` detection), bounded loops |
| **Determinism** | no clock, no randomness, no direct filesystem in scripts — everything replays |
| **Saved workflows** | `workflow_save` / `workflow_list_saved`, project scope shadows global |
| **Snippet bench** | `workflow_eval_snippet` — test a glob, a parser, or a gate against the real repo before committing it to a run |
| **Hardened sandbox** | the script runs in a sealed vm realm: the facade is realm-native, every value crossing back is cloned, and no host promise, error or object reference is reachable from script code (the `.constructor.constructor` chain is cut and guarded by tests) |
| **Stall-proof asks** | a subagent turn that produces nothing for 30 minutes is killed (process tree, not just the wrapper) and retried once before the run hears about it |
| **Cost visibility & caps** | per-subagent token breakdown (with cached share) and a per-phase timeline of asks/world.runs in every snapshot; `artifact.chart` publishes rendered charts; `max_tokens` caps a run's total spend — over budget it stops as `budget_exceeded`, and an amend with a higher cap continues from the journal |
| **Model routing** | one typed table per script: `agent(n, { model: model(kind, ROUTES) })` — the key must exist in the table (compile error otherwise), ids are cross-checked against codex's own local model registry (read for free from `~/.codex/models_cache.json` via `workflow_list_models`), and each ask journals which model actually ran |

## Install

```bash
git clone <this repo> && cd codex-dynamic-workflows
npm install
npm run build
node install.mjs          # registers the MCP server in ~/.codex/config.toml
                          # and installs the authoring skill to ~/.codex/skills/dynamic-workflows
# node install.mjs --remove   to uninstall
```

Restart Codex afterwards. The plugin also ships `plugin.json` + `mcp.json`
(Agent Plugins format) for marketplace/desktop distribution.

### Tool approvals (verified against a live session)

Codex gates MCP tool calls behind its own approval. Interactively that is one prompt too
many — the workflow surface already has its user-confirmation step (`workflow_start`) —
and in non-interactive `codex exec` an unapproved call is **blocked outright**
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

## The tool surface

`workflow_create` · `workflow_start` · `workflow_status` · `workflow_wait` ·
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

v0.2 — the full authoring/execution surface described above: 134 tests, ~97% line
coverage, CI on ubuntu and windows, verified end-to-end against a signed-in codex CLI
(typed asks, session resume with ~79% cached tokens, deterministic gates). Escalations
survive engine restarts (re-parked under their original id), the sandbox is realm-sealed
and escape-tested, stalled asks are tree-killed and retried, and snapshots carry per-phase
timelines, per-agent token breakdowns and codex config warnings.

Known simplifications vs. the ZCode original: `artifact.chart` renders a static table
with ASCII bars (no live-updating dashboards), no per-agent model routing tables or
pre-run cost estimates, and the phase timeline is a linear list with per-phase counters
rather than a dependency graph.
