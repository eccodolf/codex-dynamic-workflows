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
| **Background runs** | `workflow_plan` or `workflow_create` prepares a draft. After approval, `workflow_start` launches it in a local worker that survives the MCP client disconnecting. |
| **Journals & replay** | every settled step lands in `<run>/journal.jsonl`; resume/amend replay finished work at zero token cost — an interrupted run (engine process restarted) resumes, and an escalation that was waiting is re-parked under its original id without a new dispatch |
| **Human-visible progress** | `<run>/live.log` — every phase, log line, settled ask with token cost, and status transition, timestamped: `tail -f` it while the run works |
| **Amend, don't restart** | `workflow_amend` previews script, command, and setting changes. Repeat with the returned confirmation after approval to start a successor with compatible journal entries |
| **Holes** | `hole<T>()` parks the run mid-script; `workflow_fill_hole` previews the compiled changes. After approval, a confirmed live fill continues the parked branch where supported. Other fills use the journal for recovery |
| **Escalations** | a blocked subagent replies `{"escalate": true, "question": …}`; only that ask parks; `workflow_answer_question` returns text answers directly and sends structured tasks back to Codex for a validated result |
| **Deterministic gates** | `world.run(cmd, args)` — exit code is a value; the command set is fixed at compile time and confirmed by the user |
| **Pipelines** | `Promise.all` fan-out, per-item chaining, `channel<T>()` between stages (with `ChannelDeadlock` detection), bounded loops |
| **Workflow topology** | Use a conditional branch, a loop, or parallel work. A sequence of steps alone fails workflow validation. |
| **Determinism** | no clock, no randomness, no direct filesystem in scripts — everything replays |
| **Saved workflows** | `workflow_save` / `workflow_list_saved`, project scope shadows global |
| **Snippet bench** | `workflow_eval_snippet` — test a glob, a parser, or a gate against the real repo before committing it to a run |
| **Runtime hardening** | realm-local facade wrappers and cloned return values provide defense in depth; `node:vm` is not a security boundary and must not run untrusted workflow code |
| **Stalled asks** | a subagent turn that produces nothing for 30 minutes is killed along with its process tree. Read-only turns retry once |
| **Cost visibility & caps** | per-subagent token breakdown (with cached share) and a per-phase timeline of asks/world.runs in every snapshot; `artifact.chart` publishes rendered charts; `max_tokens` caps a run's total spend — over budget it stops as `budget_exceeded`, and an amend with a higher cap continues from the journal |
| **Model routing** | one typed table per script: `agent(n, { model: model(kind, ROUTES) })` — the key must exist in the table (compile error otherwise), ids are cross-checked against codex's own local model registry (read for free from `~/.codex/models_cache.json` via `workflow_list_models`), and each ask journals which model actually ran |

## Plan a task before running

Ask Codex to use `$workflow` with a goal and acceptance criteria. For example,
"Compare the caching strategies in the API and worker, cite evidence from each,
and show me the plan first." The `workflow_plan` MCP tool accepts a request like this.

```json
{
  "task": "Compare caching strategies and cite evidence from both components",
  "items": ["src/api", "src/worker"],
  "max_concurrency": 2
}
```

Planning uses local rules and the TypeScript compiler. It makes no model calls.
The planner uses explicit `items`, a list of 2–32 bullets or numbered items in
the task, or a set of review perspectives. It can select a strategy from English
or Russian task wording. Requests to vote (`consensus`) or compare alternatives (`treesearch`)
take precedence over the rule for changes across multiple scopes (`hybrid`).
Pass `strategy` to override automatic selection. The draft explains the choice
in `summary.plan.reason`.

| Strategy | Execution before the final check |
| --- | --- |
| `mapreduce` | Investigate each scope concurrently, then synthesize the findings |
| `pipeline` | Inspect the workspace, then produce the result |
| `adversarial` | Challenge the researcher's proposal before the author acts |
| `consensus` | Collect independent decisions, count votes and explain disagreements |
| `treesearch` | Generate alternatives, score each independently and rank them |
| `hybrid` | Investigate in parallel, critique the combined evidence and synthesize |

The strategy set and planning approach draw on
[Open Dynamic Workflows](https://github.com/Suraj1235/open-dynamic-workflows/tree/972bb98/packages/core/src).
All agents here run through the selected Codex CLI. Generated plans deny
`world.run` and default to `read-only`. With explicit `sandbox: "workspace-write"`
only the author receives write access. Other roles use `agent(name, { readOnly: true })`.
A fresh verifier checks the candidate against the request and workspace.
By default, `max_verification_rounds` is `1` and a rejection ends the run.
Set it to `2` to let the same author address the feedback once. A new
read-only verifier checks the revision independently. The draft's upper
estimate includes both extra turns. Each verdict leaves a `verification`
report. An empty explanation or a second rejection fails the run, including
when the feedback repeats. The token cap applies across rounds. Changes
already made remain in the workspace.

Review `script`, `summary.plan`, `summary.permissions` and `summary.estimate`.
To edit, resubmit the edited `draftPath` via `workflow_create` with the intended
settings. Use `workflow_configure_draft` to change concurrency or model.
After approval, pass the current `run_id` and `confirmation` to `workflow_start`.

The estimate includes `askRange` and `waveRange`, each with `min` and `max`.
It counts simple integer `for` loops and literal arrays, allows for branches
and early exits, and groups direct parallel asks in `Promise.all` by the
concurrency limit. Five sequential asks take five waves. Five independent
parallel asks with two slots take three. Wave counts are optimistic.
Turns on the same agent run serially, and writers can wait for the checkout.
No workflow code runs during estimation.

The numeric `asks` and `waves` use the upper bounds when known. A `null`
maximum means the count is unknown, for example with an agent-controlled
loop, a modified counter, a detached `ask` callback or integer overflow.
In that case the reference estimate counts the larger of the known minimum
and the number of static ask sites, assuming serial execution.
It assumes one minute per wave, 15 seconds of startup, 4,800 input and 1,200
output tokens per turn plus a script-size allowance. USD is a fixed comparison
using [GPT-5.4 API rates](https://developers.openai.com/api/docs/models/gpt-5.4)
of $2.50 per million input and $15 per million output tokens. Your Codex
subscription, model, tools, retries, loops and caching can change actual usage.
`overBudget` is advisory. The engine enforces `max_tokens` using observed usage.

When comparable completed runs exist, `summary.estimate.historical` adds their
count and nearest-rank medians for elapsed time (`p50Ms`) and observed usage
(`p50Tokens`). With at least ten samples it also includes `p90Ms` and
`p90Tokens`. Matching uses the project, isolation mode, exact script digest, model set and
requested and effective concurrency limits. Runs with no model calls or
a mid-run concurrency change, incomplete records, amendments and known
replays are excluded. Amendments retain their static estimate because they
may reuse earlier work.

Without a match, use the static estimate above. The draft saves its forecast
when prepared or reconfigured. If a server restart changes the effective
concurrency limit, the updated draft and both monitors use the new static
estimate. Both monitors compare the approved forecast with recorded time
and usage, so a completed run can inform future drafts without revising its
own forecast. USD remains a reference amount based on the static estimate.

## Install

Use Node 22 or later and a signed-in Codex CLI. Add this repository as a
marketplace source, then install **Dynamic Workflows** from the Plugins Directory
in the desktop app.

```bash
codex plugin marketplace add eccodolf/codex-dynamic-workflows
```

Open the plugin setup skill and run its doctor and demo checks. The demo uses a
temporary workspace and runs without model calls. For a real run, use
`$workflow` from the project you want the workflow to inspect.

### Standalone install

For a CLI-only setup, clone the repository, run `npm ci` and `npm run build`,
then run `node install.mjs`. Restart Codex after installing. Node can also
run the checks directly.

```bash
node dist/index.js doctor
node dist/index.js demo
node install.mjs --remove
```

The installer manages only its own config and skill files. If an earlier
installation left a skill with no ownership record, the installer reports the
conflict. Move that directory aside if you want to replace it. Runs and saved
workflows stay in their storage locations.

### Tool approval and command policy

The installer uses the Codex approval policy by default. To trust calls from
the standalone server across sessions, explicitly use `node install.mjs --auto-approve`.
For a marketplace install, configure approval in Codex for that plugin's MCP server.
A workflow's script preview applies independently of the MCP tool approval.

Use `CODEX_BIN` to select a Codex CLI, `sandbox` to set the permissions of
subagents, and `world_commands: "deny"` to disable separate workflow commands.
Command snippets require `allow_commands: true` after approval.

## Explicit entry and live viewer

Invoke **`$workflow`**, or select **Workflow** in `/skills`. The small entry skill loads
`dynamic-workflows` when a script needs to be authored. No native `/workflow` command
or Codex fork is required.

Try `$workflow Review the changes in this project without editing files`. Codex shows
the plan and asks for confirmation. Use `$workflow Show recent runs for this project`
or `$workflow Open the result of <run name>` to find past work.

`workflow_view { run_id }` and `workflow_start` return private
`http://127.0.0.1:...` dashboard links. For automatic link display in the interactive Codex CLI, install the companion
**Dynamic Workflows Dashboard** from the same marketplace after updating Dynamic
Workflows.

```bash
codex plugin add codex-dynamic-workflows-dashboard@eccodolf
```

Start a fresh CLI session and trust the companion hook through `/hooks`. Codex
checks the companion package independently, so a Dynamic Workflows update keeps
that approval. When the dashboard hook itself changes, release a new version of
the companion and review it in Codex again.

The run overview surfaces pending questions, errors, and the final result with its primary
artifact. Filter agent requests by status, name, or phase, then inspect their public
output. You can pause display, toggle follow, and copy filtered output.
The workspace and verified CLI version are visible. Final results, ordinary `report()`
items and artifact paths have their own section; generated HTML is never executed.
The web History table and the Codex Desktop card show project runs, completed and failed
requests, observed tokens, and the planner's GPT-5.4 API cost estimate in USD. Actual
billing depends on your plan. Missing historical metrics appear as a dash.
Use the sun/moon button to switch themes. The circular reveal respects reduced motion.

Place `phase()` markers inside loop bodies to browse the latest execution in both
viewers. **План** shows dependencies inferred from the script. **Факт** draws only
recorded transitions and shows branch choices and loop exits when available.
Select a pass such as **2.1** to filter requests and web output. Select a phase to
inspect individual visits, or a request to highlight its node. **Сбросить фильтр**
restores the full list. The project history stays visible throughout.

The web viewer and fullscreen Desktop show each agent attempt on a shared time
axis. The thinner segment shows queue time and the thicker one shows work.
Only measured intervals get bars. A pass or phase selection filters the rows
and rescales the axis to the visible intervals. Select a row with a click,
Enter or Space to highlight its phase and filter the web console to that
attempt. If that attempt disappears from a later snapshot, the console keeps
its filter until you change the selection. Inline Desktop keeps the compact
phase list. A replayed answer has its own label and no new CLI attempt number.

The summary below the chart compares the run's planned API cost in USD with
observed token usage. Expand it to see totals by phase, visit and model.
Totals cover the whole run even when the visible rows are filtered or limited.
Cached tokens count toward the total once.

Desktop shows up to 16 phases, 48 recent requests and 128 recent visits.
It marks incomplete snapshots. Older journals may lack the links needed to
attribute a request to a pass. Use the web viewer for the full visit list.
The viewer is read-only: execution, approvals, holes and questions stay in Codex.
It starts lazily, binds only to loopback, rejects foreign Host/Origin and write requests,
and authenticates data/SSE endpoints with a per-session token. Do not publish the link;
after restarting the MCP server, request a new one.

In an MCP Apps-compatible desktop chat, ask Codex to show the project's workflow runs. The read-only `workflow_inspect` widget shows the run table, interactive graph and timeline of phases, dependencies, and agent states. Active runs refresh automatically while the card is open. Pass `run_id` to open a specific run, or omit it to start with the latest.
The widget opens inline. Use **Развернуть** or pass `fullscreen: true` to request fullscreen on a compatible host.
In a local Codex Desktop chat, `workflow_inspect {}` uses the chat's workspace. Pass an absolute `workspace` path if the host cannot supply a workspace. Hosts without MCP Apps HTML support receive a text summary. Use `workflow_view` for the live console and artifacts.
The plugin enables the widget in its MCP server configuration. Inline display also depends on MCP Apps support in the desktop host. For a manually configured stdio server, set `CODEX_WF_MCP_APP=1` to enable the widget resource.
If Codex exposes MCP tools only through Code Mode, add `mcp__dynamic_workflows` to `features.code_mode.direct_only_tool_namespaces` for direct tool calls.
See [OpenAI's MCP UI guide](https://developers.openai.com/plugins/build/chatgpt-ui) and the [Codex App Server protocol](https://learn.chatgpt.com/docs/app-server).

The compiler follows plain variable flow, awaited operations, futures, joins, branches,
loop feedback and channel streams. Independent siblings are not linked by source order.
Container mutation and opaque flow produce graph warnings rather than guessed edges;
the graph is a conservative analysis of the supported DSL, not a JavaScript proof.
Runtime effects carry lexical phase stamps so interleaved futures stay in their own
phase. The existing `phasesTimeline` remains available alongside `phaseGraph`.

In `phaseInstances`, each new `visitId` identifies one execution of a marker.
`loopPath` lists passes from outermost to innermost. The last pass is also
available as `loop` and `iteration`. Where observed, `parentVisitId` identifies
the enclosing visit, `previousVisitId` the preceding visit on the same path,
`branchId` the selected arm, and `exitReason` how the loop ended or continued.
Join requests in `monitor.agents` by `visitId` when two branches share a phase
name. On resume, earlier visits are marked `historical`, and replaying a saved
answer adds no model usage. Older journals may lack these links.

Automatic agent telemetry does **not** require `artifact.chart` or tagged reports.
Every ask gets queue/start/process/question/retry/terminal states in `snapshot.monitor`,
including the observed PID, CLI version, requested model, lexical phase and time of the
last public CLI event. A reloaded active record is `unknown`, not proof of a live process.
Usage remains unknown until the CLI reports it. Quiet time is not fabricated progress.

`monitor.attempts` retains up to 1,000 recent attempts, including read-only turns.
Cards and attempts share a 2 MiB metadata limit. The `agentsDiscarded` and
`attemptsDiscarded` counters report how many older rows were dropped.
Match them by `executionId`, `askId` and `attempt`. The offsets `queuedMs`,
`startMs` and `endMs` measure milliseconds from the original run start. A missing
offset means that event was not observed. Work ends at process exit, so time
spent waiting for clarification stays separate. Replay adds no work interval.

`usageBreakdown` groups observed spend by phase, original visit and requested
model (`byPhase`, `byVisit`, `byModel`). It includes failed attempts and uses
the full journal even when cards or intervals have been discarded. Repeated
reports for a single attempt are cumulative. Cached tokens are already part
of the input. Missing group keys or counts indicate unavailable information.
`workflow_inspect` returns a bounded selection of attempts and groups with
opaque IDs, indicates omissions with `timelineTruncated` and keeps the full totals.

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

When Codex starts the workflow server directly, the driver uses the parent process's
executable. After restarting Codex with a new version, its workflow server
automatically uses that version. The driver checks the launcher's actual `--version`
once per execution and exposes `codexRuntime` in run metadata, snapshots, and `live.log`.

An explicit `CODEX_BIN` takes precedence. It accepts an executable, a `.cmd` file, a
JavaScript entry, or a standard npm `.ps1` shim. If the driver cannot identify a Codex
parent, it uses the npm `@openai/codex` bootstrap on Windows when available, or
`codex` on PATH. The npm bootstrap runs through Node with an explicit argument array
(`shell: false`).

### Project workspace and durable history

Pass the calling Codex session's absolute project directory as `workspace` to
`workflow_plan`, `workflow_create`, `workflow_eval_snippet`, `workflow_save` and `workflow_list_saved`.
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

### Rerun a historical workflow

Use `workflow_rerun` with a finished run ID in the same project. It checks the
stored script against its recorded digest and prepares a fresh draft with the
original inputs, settings, and saved revision. Review the draft, then pass its
current confirmation to `workflow_start`. The new run has its own journal and
records the source ID as `rerunOf` in history and exports.

The rerun uses the project's current files. Older records without a script
digest remain available in history and need a new authored draft to run again.

## Try a Git review

Use `examples/review-changes.ts` as the script source and choose the project as
the workspace. Pass `args.base` to include changes since a Git ref, or omit it
to inspect working tree changes. The example uses read-only reviewers and runs
the test gate only when `args.runTests` is true.

## Compare proposals in a tournament

The `treesearch` planner ranks proposals by score. For head-to-head comparisons,
pass [the tournament example](examples/tournament.ts) to `workflow_create`.
Replace both paths with absolute paths on your machine.

```json
{
  "workspace": "/path/to/project",
  "path": "/path/to/codex-dynamic-workflows/examples/tournament.ts",
  "sandbox": "read-only",
  "world_commands": "deny",
  "args": {
    "task": "Reduce build time without losing test coverage",
    "items": ["Cache dependencies", "Split test suites", "Reuse build outputs"]
  }
}
```

Review the draft. After approval, pass its `run_id` and `confirmation` to
`workflow_start`. Each item gets a read-only agent. Input order sets the
seeds, starting at 1. Judges compare adjacent proposals in parallel using the
same rubric. An unpaired seed advances automatically. Each `bracket` report
shows the matches, winners, reasons and any bye. A fresh read-only verifier
must approve the winning proposal before the run succeeds.

## Manage runs without a model

Run these commands from the installed plugin folder.

```bash
node dist/index.js check examples/review-changes.ts
node dist/index.js list --project <absolute-path> --status completed --limit 25
node dist/index.js status <run-id>
node dist/index.js watch <run-id> --timeout-ms 30000
node dist/index.js export <run-id> --format markdown
node dist/index.js prune-logs --project <absolute-path> --before 2026-01-01
```

`check PATH` resolves the path from your current directory and compiles the file
offline. It prints a JSON summary and exits with status 1 on an input or compile
error. It never starts Codex, runs commands from the script, or writes history,
saved workflows or drafts. The input must be a regular file up to 1 MiB.

For a ZCode `.dwf.ts` file, `check` skips the `/* zcode-workflow … */` metadata
block and checks the TypeScript body against the Codex workflow API. Diagnostics
retain the source file's line numbers. Metadata is ignored and any ZCode-only DSL
calls require adaptation before the body can pass the check.

Use `--after <nextCursor>` to page through matches, and `--saved-workflow-id`
to see runs of a saved template. The monitor streams NDJSON. Exports omit agent
output unless you pass `--include-output`. Log pruning previews files by
default. Repeat with the returned `--confirmation` to remove those logs while
retaining journals, results and artifacts.

### Publish selected results to a team folder

Choose a new absolute destination under a mounted team share or volume. Run
`publish` to preview the exact report and a manifest with each file's size and
SHA-256. Repeat the same command with the returned `--confirmation` to publish.

```bash
node dist/index.js publish <run-id> --destination /mnt/team/review-42 --format markdown --include result --include reports --attachment summary:1
```

The default report contains the run ID, status and timing. Use repeatable
`--include` flags to add the final result or reported items. The report redacts
known local workspace and history paths, common credential fields and Bearer
values. Review selected free text and attachment contents before sharing. An
`--attachment` refers to an artifact ID published by the workflow. Use
`ID:VERSION` to select a version or omit the version for the latest entry. A
workspace-backed artifact copies the file bytes available at preview time.
Changes to the selection, destination or content require a new confirmation.

Team members can open `bundle/report.json` or `bundle/report.md` in the new
folder and verify the corresponding files against `bundle/manifest.json`.
The share's filesystem permissions govern access. Each publication uses a new
folder. If the publisher is interrupted, consumers should use folders only
after `bundle/manifest.json` appears.

### Run a saved workflow on an SSH worker

The worker exposes one OpenSSH subsystem named `codex-dynamic-workflows`.
Configure it to launch `node /absolute/plugin/dist/index.js remote-worker`
under a dedicated account. In that account's launcher, set
`CODEX_WF_REMOTE_CONFIG` to an absolute, operator-controlled JSON file and
`CODEX_WF_DATA_DIR` to private, persistent worker storage. Limit subsystem
access to people allowed to run every job and read its results. The plugin
uses your existing SSH configuration and requires a known host key.

```json
{
  "version": 1,
  "jobs": {
    "review": {
      "workspace": "/srv/workflows/project",
      "workflow": "review-changes",
      "scriptDigest": "<sha256 of the UTF-8 script string in the saved definition>"
    }
  }
}
```

```bash
node dist/index.js remote prepare build-host review
node dist/index.js remote run build-host review --request-id <lowercase-uuid> --confirmation <digest>
node dist/index.js remote status build-host review --request-id <same-uuid>
```

Use the same `--args '{"key":"value"}'` with prepare and run for workflows with
inputs. Approval covers the remote workspace identity, saved ID and revision,
source digest, normalized arguments and execution limits. Use a new UUID for
each intended run. Keep the original UUID if the connection drops. The worker
reports the recorded status even after the checkout is archived, provided the
job and worker storage are retained. It reports `reserved` if it stopped before
recording a run ID. It holds the foreground request for up to 15 minutes. Interactive questions
stop the run and holes remain available through local worker tools. Results
above 64 KiB stay in worker history. Remote runs use read-only Codex sessions
with `world.run` disabled, up to four agents simultaneously per run and the
engine's 100,000-token budget. Keep the pinned workflows and their input data
under the worker operator's control.

## Schedule a saved workflow

Call `workflow_schedule_saved` with a saved definition's scope, id, revision,
project workspace, and any arguments. Specify the first eligible time in UTC
with `start_at` and the interval in minutes with `every_minutes`. Review the
preview, then repeat the exact call with its `confirmation` after approval.
The schedule retains that source revision and validated arguments. Scheduled
runs use the read-only Codex sandbox, deny `world.run`, and have one worker and
a default budget of 10,000 tracked tokens per run.

```bash
node dist/index.js schedule list
node dist/index.js schedule tick
node dist/index.js schedule disable <schedule-id>
```

A system scheduler can invoke `schedule tick` with the same `CODEX_HOME` and
`CODEX_WF_DATA_DIR` as the MCP server. A late tick processes one due occurrence
and advances to the next future boundary. Active runs defer overlapping
occurrences of the same schedule. If a scheduled run asks a question, the tick
stops it and records the question in the run journal. Resume that run with
`workflow_resume` to continue interactively. Runs parked at holes can be filled
through the usual workflow tools. Pausing an occurrence defers the next due
occurrence until you resume or stop it.

### Pause a queue

Call `workflow_pause({ run_id })` to hold new asks, retries and `world.run`
commands. Active work finishes normally. The run can finish if it needs no
more work. Snapshots and CLI `list`, `status` and `watch` report `pauseState`
as `pausing` while active processes finish, then `paused`. The usual `status`,
questions and holes remain visible. You can answer a question or fill a hole
without releasing the queue. An approved amendment inherits the pause and
continues to defer the next scheduled occurrence.

Use `workflow_resume({ run_id })` to continue a live queue in place.
Disconnecting from the service preserves the pause. A paused quota retry
also waits for manual resume. `workflow_stop` cancels active work and clears
the pause. The viewer's display pause only freezes updates to that panel.

### Runtime settings

The plugin and standalone installer use `node dist/index.js --service`.
This stdio bridge connects to a detached local worker over a named pipe on
Windows or a Unix socket. The worker keeps active runs and pending agent
questions alive when the chat disconnects. Reconnect with the same plugin
entry, version, launch directory, Codex home, launcher and workflow settings.
Use `workflow_list_runs` and `workflow_status` to find the running workflow.
Approvals and private viewer links belong to the individual MCP connection.
Request a new link with `workflow_view` after reconnecting.

The worker exits after three idle seconds with no clients, live runs or
scheduled quota recovery. A process crash or reboot still requires journal
recovery through `workflow_resume`. An interrupted run or an amendment
reconstructs shared turns from saved prompts and results in a fresh Codex
session before new work. Live turns on the same agent continue with `exec resume`.
For a process-bound server, run `node dist/index.js` without arguments.

If a writable Codex process fails or stops before a valid reply reaches the
journal, `workflow_status` reports `writeOutcome: "unknown"`. This includes
stopping while a typed correction is pending. Resume, quota recovery and
amendment are blocked to avoid repeating an edit. Check the workspace
diff and any external effects, including work by a surviving child process.
Use `workflow_stop` if the interrupted run still shows as running. After review,
`workflow_rerun` prepares a fresh draft for explicit approval. It repeats
the whole script, so remove any already applied work from a new draft if needed.
Only read-only turns automatically retry transient connection failures.
Saved questions reopen under their original IDs. Resolve a writable agent's
question in the original run and let its ask settle before amending.
If the token budget prevents this, review the effects with the owner. Use
`workflow_create` with a higher `max_tokens` to prepare only the remaining
work. Include the clarification and leave out completed edits.
Older journals without writable attempt markers retain their previous
replay behavior.

Public progress refreshes the 30-minute idle timer. Set
`CODEX_WF_MAX_TURN_MS` to impose a separate wall-clock deadline per turn
(0 disables this deadline). The `permissions` object in drafts and snapshots
distinguishes the default subagent sandbox, workflow command policy and
history access. The legacy `readOnly` field describes history access only.

Set `CODEX_WF_MODE` to `explicit` (default), `off`, or `auto` before
starting the MCP session. Auto mode permits a proposal. Launch approval is
bound to the actual draft and can be retained for that exact script, settings,
workspace, and input in the current session. `workflow_draft` inspects a
prepared run and `workflow_configure_draft` changes the model or parallelism
before starting.

Use `workflow_retune` to change the concurrency of an active run. A model
change is an amendment and can reuse compatible results or recompute steps
with the selected default model. `CODEX_WF_MAX_ACTIVE_AGENTS` sets the shared
limit per engine (16 by default). Opt in to per-model adjustment with
`CODEX_WF_ADAPT_CONCURRENCY=1` and set its starting bound with
`CODEX_WF_MODEL_CONCURRENCY`.

### Scheduling writers

Use `agent("client", { writes: ["src/client", "test/client.test.ts"] })` to
declare the files or directories an agent plans to edit. Use project-relative
paths, or `.` for the whole checkout. The draft lists normalized declarations
under `summary.writes`. A `null` path list means the script computes it at runtime.
The engine resolves links, rejects paths outside the project and includes the
normalized scope in the agent's replay key.

Across runs in the same engine and checkout, overlapping writers wait before
taking a model slot. A directory includes its descendants. When a workflow
declares scopes, a writer with no declaration and each `world.run` reserve
the whole checkout. Two workflows without declarations keep their previous
parallelism. Approved `workflow_eval_snippet` commands also wait for declared
writes. If the snippet times out, queued commands are canceled and active
commands retain their reservation until they exit. Read-only agents bypass the
write queue. The graph shows when a
path is busy. A clarification releases the reservation until the next turn.

Declarations coordinate scheduling only. They grant no permissions, provide
no filesystem isolation and cannot coordinate other engines or external edits.

### Isolated writers

Pass `isolation: "worktree"` to `workflow_create` with `sandbox: "workspace-write"`
to prepare changes without editing the project checkout. Start at a clean Git
root with workflow history outside the project. Git index entries marked
`assume-unchanged` or `skip-worktree` can hide edits, so isolation stops
and retains the checkout when it detects either flag. Review `settings.baseHead`,
`summary.writes` and the script, then pass the current confirmation to
`workflow_start`. Isolation disables `world.run` and ignores `auto_confirm`.
Each writer keeps its own detached worktree at the approved commit. Writers
can run concurrently even on the same path. Read-only agents in the script,
`files` and `git` still inspect the original project.

`workflow_status` lists private local `patches` with the agent, base commit,
SHA-256 digest, files, declared paths and any scope violations. Undeclared
writers cover the whole tree. A patch includes additions, deletions and binary
changes. Git ignores untracked files matched by ignore rules. Standard exports
and published reports omit the patches. No patch is applied automatically.
Check the retained worktrees beside the run's `script.ts` after a failure.
Only clean writer checkouts with verified exports are removed on completion.
An amendment keeps the base and can restore compatible edits. A rerun prepares
a fresh draft against the current clean HEAD.

At completion the engine combines the patches in dispatch order in another
detached worktree. A scope violation blocks the set. A conflict lists affected
files and preserves the original patches. Changes to submodule references
are unsupported. For nonempty compatible changes, an independent read-only
Codex turn reviews the combined tree. The staged diff, working tree and
workflow script must stay unchanged throughout review. This extra turn
counts toward the run's token budget. The draft includes this optional turn
in the upper call and wave counts and the numeric estimate. It adds no
parallel slot and leaves the minimum unchanged. Check `workflow_status.integration` for
the verdict and files. Both dashboards show the outcome and cannot apply edits.
If the host does not identify the caller project, include its absolute
`workspace` path on both calls.

1. Call `workflow_apply({ run_id })` on a completed, approved run to preview the
   project, base commit, files, change summary, SHA-256 digest and feedback.
   The exact diff is in `patches/<digest>.patch` beside the run's `script.ts`.
2. Show the preview to the owner. After separate approval, repeat
   `workflow_apply({ run_id, confirmation })` in the same MCP session. The
   confirmation applies only to those reviewed changes. Draft and start
   approvals do not authorize this step.
3. If this engine has a running or queued writer for the checkout, it refuses
   application. Wait for writers to finish and review the checkout again.
   The engine rechecks the verdict, original and combined patch bytes, clean
   checkout, base commit and `git apply --check` under lock. Ignored files
   blocking a target path also prevent application. The engine compares the
   resulting diff with the approved bytes before reporting success. Changes
   stay unstaged without a commit or push. Check the previewed file list
   because new ignore rules can hide added files from `git status`.
   If the journal reports
   `unknown`, compare the working tree, including new files, with the saved
   patch. Do not retry. The run blocks another application even after restart.

Set `CODEX_WF_AUTO_RESUME_QUOTA=1` in the MCP server environment to enable
quota recovery for approved runs with `sandbox: "read-only"` and
`world_commands: "deny"`. When Codex reports a usage limit, the server checks
the account's Codex quota windows. If it can confirm a reset time and the
run has token budget left, it saves the time. At least 60 seconds after the
reset, the server checks that the same account can use its included quota
again before resuming the run once from its journal. A restarted MCP server
picks up pending runs with the same Codex home and launcher configuration
while the setting is enabled.

`workflow_status` shows `quotaResumeAt` in Unix milliseconds when a retry is
scheduled. Call `workflow_stop` on the stopped run to cancel it, or
`workflow_resume` to continue manually. Quota errors without a confirmed reset
time leave the run stopped for manual recovery.

## The tool surface

`workflow_plan` · `workflow_create` · `workflow_start` · `workflow_status` · `workflow_view` · `workflow_wait` ·
`workflow_pause` · `workflow_stop` · `workflow_resume` · `workflow_rerun` · `workflow_apply` · `workflow_amend` · `workflow_fill_hole` ·
`workflow_answer_question` · `workflow_eval_snippet` · `workflow_save` ·
`workflow_list_saved` · `workflow_list_models` · `workflow_list_runs`

The authoring contract Codex reads lives in [`skills/dynamic-workflows/SKILL.md`](skills/dynamic-workflows/SKILL.md).

## Layout

```
src/
  facade.ts     the ambient DSL the scripts are typechecked against
  compiler.ts   AST analysis + strict tsc diagnostics (literal commands, name rules, …)
  transform.ts  hole splicing, ask<T> rewriting, transpile to sandbox JS
  planner.ts    task decomposition, strategies, verification and estimates
  service.ts    local worker and stdio bridge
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

### Live Codex CLI smoke test

With Dynamic Workflows and Dynamic Workflows Dashboard installed and enabled,
sign in to Codex and trust the dashboard hook through `/hooks`. Complete the Codex folder trust prompt
for this checkout, then run these commands from the repository root.

```bash
npm ci --prefix scripts/cli-smoke
node scripts/cli-smoke/run.mjs
```

The runner opens a fresh interactive CLI with the existing configuration and
executes the repository’s `codex-parent-cli-smoke` workflow once. It requires one
real subagent, a `completed` run, and a `parent` launcher matching the starting
CLI’s version. It verifies that the terminal displays the dashboard link after
`workflow_start` completes and before the first `workflow_wait`. On Windows the
runner uses the current bundled Codex executable when available. Pass a native
Codex executable path as the first argument to test another installation.

The runner writes a redacted `cli-trace.jsonl` and, on success, `verified.json`
under `.smoke/`. The summary points to the plugin’s `live.log`.

## Status & scope

The plugin includes dependency graphs, a read-only loopback SSE viewer, replay-safe
report projections, model routing and an explicit workflow entry skill. Backend tests
and a clean-checkout bundle E2E run on Ubuntu/Windows with Node 22/24. Browser checks
cover desktop/mobile layout, live updates, safe text labels, pause/resume and reconnect.

Remaining limitations: graph analysis is conservative and reports ambiguous flow;
`node:vm` is defense in depth, not an isolation boundary for untrusted code. Token
budgets are observed after completed asks, not hard prepaid spending quotas; the
USD estimate uses a fixed API comparison rate. Broader runtime
correctness work (same-agent FIFO, cancellation and deeper typed validation) is outside
this observability release.
