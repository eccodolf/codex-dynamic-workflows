import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { createHmac, randomBytes } from "node:crypto";
import { acquireWorkflowOwner, realmContext, WORKFLOW_SYNC_TIMEOUT_MS } from "./engine.js";
import { Store } from "./store.js";
import { compileWorkflow, formatDiagnostics } from "./compiler.js";
import { buildExecSource, spliceHoleFills } from "./transform.js";
import * as world from "./world.js";
import { listCodexModels, readConfigDefaultModel } from "./models.js";
import { WorkflowViewer } from "./viewer.js";
import { historicalEstimate, listRunPage, projectKey } from "./history.js";
import { normalizeWrites } from "./write-queue.js";
import { inspectionResult, MCP_APP_TOOL } from "./mcp-app.js";
import { prepareSchedule, schedulePreview, ScheduleStore } from "./schedules.js";
import { planWorkflow, strategies, estimate } from "./planner.js";
import { clamp, sha256, truncate } from "./util.js";
import { assertCleanBase, assertExternalStorage, git, isolationMode } from "./worktrees.js";
import { applyCheckedPatch, approvedPatch } from "./integration.js";
const str = (description) => ({ type: "string", description });
const int = (description) => ({ type: "integer", description });
const workspaceField = str("Absolute existing project working directory from the calling Codex session, NOT the plugin/skill directory. All relative paths and commands use it. Pass it explicitly when the caller root is unknown.");
const historyWorkspaceField = str("Optional absolute project directory for discovering read-only legacy project-local history. Does not change a run's recorded workspace.");
const savedScopeField = { type: "string", enum: ["project", "global"], description: "Library scope." };
const savedExpectedFields = {
    expected_id: str("Stable id of the selected definition."),
    expected_revision: int("Revision of the selected definition."),
};
const savedSelectionFields = {
    workspace: workspaceField,
    name: str("Saved workflow name."),
    scope: savedScopeField,
    ...savedExpectedFields,
};
export const TOOLS = [
    {
        name: "workflow_plan",
        description: "Design a Codex workflow from a task without launching any agents. Returns an editable draft with roles, independent verification, token, USD reference and time estimates. Show it and obtain approval before workflow_start.",
        inputSchema: {
            type: "object",
            properties: {
                task: str("The goal and acceptance criteria in the user's own language."),
                workspace: workspaceField,
                name: str("Optional short run label."),
                strategy: { type: "string", enum: strategies, description: "Override automatic selection. See summary.plan.reason for the rationale." },
                items: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 32, description: "Independent scopes, alternatives or perspectives." },
                max_verification_rounds: { type: "integer", enum: [1, 2], description: "Default 1. Set 2 to allow one author revision and a fresh read-only check after rejection." },
                sandbox: { type: "string", enum: ["read-only", "workspace-write"], description: "Default read-only. Only the author can edit when workspace-write is requested." },
                model: str("Optional Codex model."),
                max_concurrency: int("Maximum parallel agents."),
                max_tokens: int("Workflow token budget."),
                invocation: { type: "string", enum: ["explicit", "auto"] },
            },
            required: ["task"],
            additionalProperties: false,
        },
    },
    {
        name: "workflow_create",
        description: "Compile a dynamic-workflow script and prepare a run (the user must confirm before workflow_start). " +
            "The script is TypeScript orchestrating subagents: agent().ask<T>(), phase(), world.run() gates, files/git reads, channels, holes. " +
            "It must branch, loop, or run parallel work. A sequence of steps alone is rejected. " +
            "Returns compile diagnostics (with the draft file path to Edit and resubmit via `path`) or a run summary for confirmation. " +
            "Pass exactly one source: `script` (inline; saved to a draft file the result names), `saved` (a saved workflow by name), or `path` (a script file).",
        inputSchema: {
            type: "object",
            properties: {
                workspace: workspaceField,
                name: str("Short run label in the user's language. Always pass it for an inline script."),
                script: str("The whole workflow script, inline. Exactly one of script/saved/path."),
                path: str("A script file on disk (relative or absolute), usually the draft a previous result named. Exactly one of script/saved/path."),
                saved: {
                    type: "object",
                    description: "A saved workflow to run. Exactly one of script/saved/path.",
                    properties: {
                        name: str("Saved workflow name (see workflow_list_saved)."),
                        scope: { type: "string", enum: ["project", "global"], description: "Which archive to take it from; omit for the normal lookup order." },
                        ...savedExpectedFields,
                        args: { type: "object", description: "Values for the arguments the workflow declares.", additionalProperties: true },
                    },
                    required: ["name"],
                },
                args: { type: "object", description: "Values for arguments a `path` script reads off `args`.", additionalProperties: true },
                max_concurrency: int("Upper bound on subagents working at once. Only when the user asks to limit parallelism."),
                max_tokens: int("Total token budget for the run (input+output across asks). When spent exceeds the cap the run stops as budget_exceeded; raise the cap with workflow_amend to continue from the journal."),
                model: str("Model for the subagents, the name the user used. Only when the user asks."),
                sandbox: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"], description: "Codex sandbox for subagent sessions. Default workspace-write." },
                isolation: { type: "string", enum: ["worktree"], description: "Use detached Git checkouts and a separate read-only verification turn for combined changes. Requires a clean Git root and workspace-write. Disables world.run. Applying requires separate owner approval." },
                world_commands: { type: "string", enum: ["allow", "deny"], description: "Whether the workflow may run the external commands shown in the plan." },
                invocation: { type: "string", enum: ["explicit", "auto"], description: "Mark an automatic draft proposal as auto. Omit for an explicit request." },
                use_session_consent: { type: "boolean", description: "Use a matching exact-draft session grant if the user requested it." },
                auto_confirm: { type: "boolean", description: "Explicit mode only. Already approved this exact script and settings in chat." },
            },
            additionalProperties: false,
        },
    },
    {
        name: "workflow_preferences",
        description: "Read this MCP server's CODEX_WF_MODE and whether automatic draft proposals are enabled.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
        name: "workflow_draft",
        description: "Read the full script, phases, roles and effective settings of a prepared run. No execution.",
        inputSchema: { type: "object", properties: { run_id: str("Prepared run id."), workspace: historyWorkspaceField }, required: ["run_id"], additionalProperties: false },
    },
    {
        name: "workflow_configure_draft",
        description: "Change a prepared run's model or concurrency and return a new preview. Does not start execution.",
        inputSchema: { type: "object", properties: {
                run_id: str("Prepared run id."), model: { type: ["string", "null"], description: "Explicit model, or null to use the configured default." },
                max_concurrency: int("New upper bound, 1–64."), workspace: historyWorkspaceField,
            }, required: ["run_id"], additionalProperties: false },
    },
    {
        name: "workflow_allow_session",
        description: "After the user explicitly approves repeated runs of this exact draft, grant consent limited to its script, project, arguments and settings in this MCP session.",
        inputSchema: { type: "object", properties: {
                run_id: str("Prepared run id."), confirmation: str("Current draft confirmation. Supply only after the user approves session consent."),
                workspace: historyWorkspaceField,
            }, required: ["run_id", "confirmation"], additionalProperties: false },
    },
    {
        name: "workflow_start",
        description: "Start a prepared run after the user confirmed it. Takes the run_id from workflow_create.",
        inputSchema: { type: "object", properties: { run_id: str("Run id from workflow_create."),
                confirmation: str("Current draft confirmation after user approval."), use_session_consent: { type: "boolean" } },
            required: ["run_id"], additionalProperties: false },
    },
    {
        name: "workflow_status",
        description: "Instant snapshot of one run: status, phases, pending holes and questions, log tail, reported items, artifacts, final result or error. " +
            "Never waits. Terminal states: completed / errored / stopped / superseded. If writeOutcome is unknown, check the workspace and external effects before a fresh run.",
        inputSchema: { type: "object", properties: { run_id: str("Run id."), workspace: historyWorkspaceField }, required: ["run_id"], additionalProperties: false },
    },
    {
        name: "workflow_view",
        description: "Open the read-only local viewer for a run: returns a private loopback link with automatic agent activity/public output, its phase dependency graph and optional report dashboards. No model calls. The viewer is scoped to this MCP session; do not share its private link.",
        inputSchema: { type: "object", properties: { run_id: str("Run to view (prepared, running or historical)."), workspace: historyWorkspaceField }, required: ["run_id"], additionalProperties: false },
    },
    {
        name: "workflow_wait",
        description: "Wait for something to change in a run (status transition, a new hole or question), then return a snapshot. " +
            "Returns timedOut: true when the timeout elapses with no change — call again. This is the replacement for push notifications: after workflow_start, loop on this.",
        inputSchema: {
            type: "object",
            properties: { run_id: str("Run id."), timeout_ms: int("Wall clock to wait, ms. Default 120000, max 600000.") },
            required: ["run_id"],
            additionalProperties: false,
        },
    },
    {
        name: "workflow_pause",
        description: "Pause new asks, retries and external commands. Active work finishes. Use workflow_resume to continue.",
        inputSchema: { type: "object", properties: { run_id: str("Run id.") }, required: ["run_id"], additionalProperties: false },
    },
    {
        name: "workflow_stop",
        description: "Stop a running or waiting run. Interrupting a writable ask may prevent resume and amendment.",
        inputSchema: { type: "object", properties: { run_id: str("Run id."), reason: str("Why it is being stopped, for the journal.") }, required: ["run_id"], additionalProperties: false },
    },
    {
        name: "workflow_resume",
        description: "Continue a paused live queue in place. For stopped or interrupted runs, replay settled steps without spending tokens. An unknown write outcome blocks replay and amendment. Verify effects before approving a fresh workflow_rerun.",
        inputSchema: { type: "object", properties: { run_id: str("Run id.") }, required: ["run_id"], additionalProperties: false },
    },
    {
        name: "workflow_rerun",
        description: "Prepare a fresh draft from a finished run's verified script, stored inputs and settings in the same project. Review it and give workflow_start the current confirmation after the user approves.",
        inputSchema: {
            type: "object",
            properties: { run_id: str("Source run id."), workspace: str("Absolute path to the caller project.") },
            required: ["run_id"], additionalProperties: false,
        },
    },
    {
        name: "workflow_apply",
        description: "Preview a verified worktree patch. Show the project, base commit, files, digest and summary. Only after separate owner approval, repeat with this confirmation to apply once without committing or pushing. Never retry an unknown outcome.",
        inputSchema: {
            type: "object",
            properties: {
                run_id: str("Completed isolated run id."),
                workspace: str("Absolute path to the project if the caller root is unknown."),
                confirmation: str("Current patch confirmation after separate owner approval."),
            },
            required: ["run_id"], additionalProperties: false,
        },
    },
    {
        name: "workflow_retune",
        description: "Change the current run's concurrency without restarting it. Running agents continue and the new limit applies to the queue.",
        inputSchema: {
            type: "object",
            properties: { run_id: str("Run id."), max_concurrency: int("New upper bound, 1–64.") },
            required: ["run_id", "max_concurrency"],
            additionalProperties: false,
        },
    },
    {
        name: "workflow_amend",
        description: "Prepare a revision without interrupting the run. Show the user the changes, then repeat the exact call with its confirmation only after approval. " +
            "The confirmed revision starts a successor and imports compatible journal entries. Pass script or path, or omit both to change only settings.",
        inputSchema: {
            type: "object",
            properties: {
                run_id: str("Run to revise."),
                confirmation: str("Confirmation from a matching preview. Supply only after the user approves."),
                script: str("The whole revised script, inline. This OR path, never both."),
                path: str("The revised script's file, usually the run's own script file edited in place. This OR script, never both."),
                name: str("Display label for the new run."),
                max_concurrency: int("New concurrency limit; omit to keep."),
                max_tokens: { type: ["integer", "null"], description: "New total token budget. Omit to keep the cap, pass null to remove it." },
                model: str("New subagent model; omit to keep."),
                completed_steps: { type: "string", enum: ["reuse", "recompute"], description: "Preserve compatible completed steps or rerun steps using the default model. Default reuse." },
                sandbox: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"], description: "New sandbox; omit to keep." },
                world_commands: { type: "string", enum: ["allow", "deny"], description: "External command policy, omit to keep." },
            },
            required: ["run_id"],
            additionalProperties: false,
        },
    },
    {
        name: "workflow_fill_hole",
        description: "Supply the body of a hole a run is waiting at. Write ONLY the statements of the hole's function (no hole() call, no arrow); they are compiled WHERE THE HOLE STANDS and see every binding declared before it. " +
            "The first call previews the fill. After the user approves it, repeat the exact call with its confirmation. A supported live fill continues the waiting branch. A cold or unsupported fill replays settled steps from the journal.",
        inputSchema: {
            type: "object",
            properties: {
                run_id: str("Run waiting at the hole."),
                confirmation: str("Confirmation from a matching preview. Supply only after the user approves."),
                hole: str("The hole's name or id (hole#…), from the notification or workflow_status)."),
                script: str("The statements, inline. This OR path."),
                path: str("A file holding the statements. This OR script."),
            },
            required: ["run_id", "hole"],
            additionalProperties: false,
        },
    },
    {
        name: "workflow_answer_question",
        description: "Answer a blocking question a subagent escalated (id looks like dwfq-…, from workflow_status). Structured asks resume with the clarification and validate the final result. Text asks return the answer verbatim. Other agents continue while the question is open.",
        inputSchema: {
            type: "object",
            properties: { question_id: str("Question id from workflow_status."), answer: str("The answer text, delivered verbatim.") },
            required: ["question_id", "answer"],
            additionalProperties: false,
        },
    },
    {
        name: "workflow_eval_snippet",
        description: "Compile and run a small snippet synchronously against the same compiler and sandbox a run uses: files.*, git.*, world.run and log only — no agent(). " +
            "The test bench for workflow authoring: check what a glob returns, how a command's output parses, whether a gate predicate works. Nothing persists.",
        inputSchema: {
            type: "object",
            properties: { workspace: workspaceField, code: str("The snippet, inline. This OR path."), path: str("A file holding the snippet. This OR code. Relative to workspace."), timeout_ms: int("Default 60000, max 600000."), allow_commands: { type: "boolean", description: "Allow confirmed external commands. Omit for read-only inspection." } },
            additionalProperties: false,
        },
    },
    {
        name: "workflow_save",
        description: "Save an authored script or the script from a selected run in Project or Global. Set preview to validate without saving. Save only on user request.",
        inputSchema: {
            type: "object",
            properties: {
                workspace: workspaceField,
                name: str("File-safe identifier: letters, digits, dot, dash, underscore."),
                description: str("One line saying what the workflow does."),
                whenToUse: str("When this workflow is the right answer."),
                scope: { type: "string", enum: ["project", "global"], description: '"project" depends on this repository; "global" depends on nothing in it. Required.' },
                args: {
                    type: "object",
                    description: "Argument declarations the script reads off `args`.",
                    additionalProperties: {
                        type: "object",
                        properties: {
                            type: { type: "string", enum: ["string", "number", "boolean", "json"] },
                            description: str("What this argument means."),
                            required: { type: "boolean" },
                            default: {},
                        },
                        required: ["type", "description"],
                    },
                },
                script: str("Inline script. Exactly one of script, script_path or run_id."),
                script_path: str("Authored file. Exactly one of script, script_path or run_id."),
                run_id: str("Save the script recorded for this run as-is."),
                preview: { type: "boolean", description: "Validate and return a draft and argument form without saving." },
                overwrite: { type: "boolean", description: "Replace only the selected definition. Supply its id and revision." },
                ...savedExpectedFields,
            },
            required: ["name", "description", "scope"],
            additionalProperties: false,
        },
    },
    {
        name: "workflow_schedule_saved",
        description: "Preview a recurring schedule for a saved revision. Repeat the exact call with its confirmation only after user approval.",
        inputSchema: { type: "object", properties: {
                ...savedSelectionFields,
                args: { type: "object", description: "Values for the saved workflow arguments." },
                start_at: str("First eligible occurrence in UTC, for example 2026-12-04T12:00:00Z."),
                every_minutes: int("Recurring interval in minutes."),
                model: str("Optional Codex default model for this schedule."),
                max_tokens: int("Token budget per run. Default 10000."),
                confirmation: str("Confirmation from a matching preview. Supply only after the user approves."),
            }, required: ["name", "scope", "expected_id", "expected_revision", "start_at", "every_minutes"], additionalProperties: false },
    },
    {
        name: "workflow_list_schedules",
        description: "List durable local schedules and their next due times.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
        name: "workflow_disable_schedule",
        description: "Disable a local schedule after the user requests it. Existing runs remain available.",
        inputSchema: { type: "object", properties: { schedule_id: str("The id from workflow_list_schedules.") },
            required: ["schedule_id"], additionalProperties: false },
    },
    {
        name: "workflow_list_saved",
        description: "List saved workflow definitions. With scope all, project and global are listed separately. Otherwise the default lookup lets project shadow global.",
        inputSchema: { type: "object", properties: { workspace: workspaceField,
                scope: { type: "string", enum: ["project", "global", "all"] } }, additionalProperties: false },
    },
    {
        name: "workflow_get_saved",
        description: "Read a saved definition and its argument form. Pass scope, expected_id and expected_revision to check a catalog selection.",
        inputSchema: { type: "object", properties: savedSelectionFields, required: ["name"], additionalProperties: false },
    },
    {
        name: "workflow_move_saved",
        description: "Move or rename an explicitly selected saved definition. Existing runs are kept.",
        inputSchema: { type: "object", properties: { ...savedSelectionFields, to_scope: savedScopeField, target_name: str("Optional new definition name.") },
            required: ["name", "scope", "expected_id", "expected_revision", "to_scope"], additionalProperties: false },
    },
    {
        name: "workflow_delete_saved",
        description: "Delete an explicitly selected saved definition after the user asks. Existing runs are kept.",
        inputSchema: { type: "object", properties: savedSelectionFields,
            required: ["name", "scope", "expected_id", "expected_revision"], additionalProperties: false },
    },
    {
        name: "workflow_import_saved",
        description: "Save a portable definition bundle in the chosen scope. Import never starts a run.",
        inputSchema: { type: "object", properties: { ...savedSelectionFields, bundle: { type: "object" }, overwrite: { type: "boolean" } },
            required: ["scope", "bundle"], additionalProperties: false },
    },
    {
        name: "workflow_export_saved",
        description: "Read a portable definition bundle containing the script and argument declarations.",
        inputSchema: { type: "object", properties: savedSelectionFields, required: ["name"], additionalProperties: false },
    },
    {
        name: "workflow_list_models",
        description: "List the models this codex install can use, for free: read from codex's own local registry (~/.codex/models_cache.json), with the config.toml default marked. " +
            "Use it before writing model routing tables — the slugs here are exactly what `-m` and model() accept.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
        name: "workflow_list_runs",
        description: "List persistent and legacy runs newest first. Filter by project, name or status and pass the previous nextCursor to page results.",
        inputSchema: {
            type: "object",
            properties: {
                workspace: historyWorkspaceField,
                project: str("Absolute path to filter the history to one project."),
                name: str("Case-insensitive part of the run name."),
                status: str("Exact stored run status."),
                saved_workflow_id: str("Stable id of the saved workflow that the run was created from."),
                limit: int("Number of rows, 1–200."),
                after: str("Cursor from the previous page."),
            },
            additionalProperties: false,
        },
    },
];
export async function callTool(ctx, name, args) {
    const { engine, store } = ctx;
    try {
        if (["workflow_start", "workflow_status", "workflow_view", "workflow_wait", "workflow_pause", "workflow_stop", "workflow_resume", "workflow_retune", "workflow_amend", "workflow_fill_hole", "workflow_answer_question", "workflow_list_runs"].includes(name))
            await callerWorkspace(ctx, args);
        switch (name) {
            case "workflow_plan": {
                const { task, strategy, items, name, workspace, model, max_concurrency, max_tokens, sandbox = "read-only", invocation } = args;
                if (sandbox !== "read-only" && sandbox !== "workspace-write")
                    throw new Error("Unsupported plan sandbox.");
                const { plan, script } = planWorkflow(task, strategy, items, sandbox === "workspace-write", args.max_verification_rounds);
                return await workflowCreate(ctx, {
                    script, name: name ?? plan.strategy, workspace, model, max_concurrency, max_tokens, sandbox, invocation, world_commands: "deny",
                }, plan);
            }
            case "workflow_create":
                return await workflowCreate(ctx, args);
            case "workflow_preferences": {
                const mode = workflowMode();
                return { text: json({ mode, allowAutomaticDrafts: mode === "auto", sessionConsent: "exact-draft", setting: "CODEX_WF_MODE" }) };
            }
            case "workflow_draft":
            case "workflow_configure_draft":
            case "workflow_allow_session": {
                if (name !== "workflow_draft")
                    requireWorkflowsEnabled();
                await callerWorkspace(ctx, args);
                const run = engine.getRun(reqRunId(args));
                if (run.meta.rerunOf)
                    await projectRun(ctx, args, run);
                if (name === "workflow_draft")
                    return { text: json(draftView(ctx, run, preparedScript(run))) };
                return run.withOwnership(() => {
                    const script = preparedScript(run);
                    if (name === "workflow_allow_session") {
                        const settings = draftSettings(run);
                        const fingerprint = draftFingerprint(run, script, settings);
                        requireDraftConfirmation(ctx, run, fingerprint, args.confirmation);
                        if (!settings.model)
                            throw new Error("Choose an explicit model before granting session consent.");
                        const approved = draftSession(ctx).approved;
                        if (approved.size >= 64)
                            approved.delete(approved.values().next().value);
                        approved.add(fingerprint);
                        return { text: json({ allowed: true, run_id: run.id, scope: "session", settings }) };
                    }
                    return { text: json(prepareDraft(ctx, run, script, args)) };
                });
            }
            case "workflow_start": {
                const mode = requireWorkflowsEnabled();
                const run = engine.getRun(reqRunId(args));
                if (run.meta.rerunOf)
                    await projectRun(ctx, args, run);
                ctx.viewer ??= new WorkflowViewer(engine);
                const dashboardUrl = await ctx.viewer.open(run.id);
                return run.withOwnership(() => {
                    const script = preparedScript(run);
                    const settings = draftSettings(run);
                    const fingerprint = draftFingerprint(run, script, settings);
                    if (run.meta.plan && args.confirmation === undefined)
                        throw new Error("Pass the current plan confirmation after user approval.");
                    if (run.meta.rerunOf && args.confirmation === undefined) {
                        throw new Error("Pass the current rerun confirmation after user approval.");
                    }
                    if (args.confirmation !== undefined)
                        requireDraftConfirmation(ctx, run, fingerprint, args.confirmation);
                    const session = args.use_session_consent === true;
                    if (session && !draftSession(ctx).approved.has(fingerprint))
                        throw new Error("No matching session consent for this draft.");
                    if ((mode === "auto" || run.meta.isolation) && !session && args.confirmation === undefined) {
                        throw new Error("Pass the current draft confirmation or matching session consent after user approval.");
                    }
                    if (run.meta.isolation)
                        assertCleanBase(run.meta.workspace, run.meta.baseHead);
                    if (session || args.confirmation !== undefined)
                        pinDraftModel(run, settings.model);
                    const effectiveConcurrency = Math.min(settings.maxConcurrency, engine.maxActiveAsks);
                    if (run.meta.forecast && run.meta.effectiveConcurrency !== effectiveConcurrency) {
                        const { minutes, tokens } = draftView(ctx, run, script).summary.estimate;
                        run.meta.forecast = { minutes, tokens };
                        run.meta.effectiveConcurrency = effectiveConcurrency;
                    }
                    if (run.meta.forecast && run.meta.forecastModel !== (settings.model ?? undefined))
                        delete run.meta.forecast.historical;
                    void run.startExecution();
                    return { text: json({ started: true, dashboardUrl, snapshot: run.snapshot() }) };
                });
            }
            case "workflow_status":
                return { text: json(engine.getRun(reqRunId(args)).snapshot()) };
            case MCP_APP_TOOL.name: {
                if (!ctx.mcpAppEnabled)
                    throw new Error("Workflow inspection is disabled. Use workflow_view.");
                const selected = args.run_id === undefined ? undefined : await projectRun(ctx, args);
                const workspace = selected?.workspace ?? await projectWorkspace(ctx, args);
                const { runs } = listRunPage(engine, { project: workspace, limit: 8 });
                return inspectionResult(selected?.run ?? (runs[0] && engine.getRun(runs[0].id)), runs);
            }
            case "workflow_view": {
                const runId = reqRunId(args);
                ctx.viewer ??= new WorkflowViewer(engine);
                return { text: json({ run_id: runId, url: await ctx.viewer.open(runId) }) };
            }
            case "workflow_wait": {
                const run = engine.getRun(reqRunId(args));
                const timeoutMs = clamp(Number(args.timeout_ms ?? 120_000), 1000, 600_000);
                const reason = await run.waitChange(timeoutMs);
                const snapshot = engine.getRun(run.id).snapshot();
                return { text: json({ ...snapshot, timedOut: reason === "timeout" }) };
            }
            case "workflow_pause": {
                const run = engine.getRun(reqRunId(args));
                run.pause();
                return { text: json({ paused: true, snapshot: run.snapshot() }) };
            }
            case "workflow_stop": {
                const run = engine.getRun(reqRunId(args));
                run.stop(String(args.reason ?? "model"));
                return { text: json({ stopped: true, snapshot: run.snapshot() }) };
            }
            case "workflow_resume": {
                const run = engine.getRun(reqRunId(args));
                run.resume();
                return { text: json({ resumed: true, snapshot: run.snapshot() }) };
            }
            case "workflow_rerun":
                return await workflowRerun(ctx, args);
            case "workflow_apply":
                return await workflowApply(ctx, args);
            case "workflow_retune": {
                const run = engine.getRun(reqRunId(args));
                if (typeof args.max_concurrency !== "number")
                    throw new Error("max_concurrency must be an integer from 1 to 64");
                if (run.meta.status === "awaiting_confirmation") {
                    prepareDraft(ctx, run, preparedScript(run), { max_concurrency: args.max_concurrency });
                }
                else
                    run.setMaxConcurrency(args.max_concurrency);
                return { text: json({ tuned: true, snapshot: run.snapshot() }) };
            }
            case "workflow_amend":
                return await workflowAmend(ctx, args);
            case "workflow_fill_hole":
                return await workflowFillHole(ctx, args);
            case "workflow_answer_question":
                return await workflowAnswerQuestion(ctx, args);
            case "workflow_eval_snippet":
                return await evalSnippet(ctx, args);
            case "workflow_save":
                return await saveWorkflow(ctx, args);
            case "workflow_schedule_saved":
                return await scheduleSavedWorkflow(ctx, args);
            case "workflow_list_schedules":
                return { text: json({ schedules: new ScheduleStore(engine).list() }) };
            case "workflow_disable_schedule":
                return { text: json({ schedule: new ScheduleStore(engine).disable(String(args.schedule_id ?? "")) }) };
            case "workflow_list_saved": {
                const scope = args.scope === undefined || args.scope === "all" ? args.scope : requireSavedScope(args.scope);
                return { text: json(new Store(await selectWorkspace(ctx, args)).list(scope)) };
            }
            case "workflow_get_saved":
            case "workflow_export_saved": {
                const catalog = new Store(await selectWorkspace(ctx, args));
                const workflow = getSavedDefinition(catalog, args);
                return { text: json(name === "workflow_get_saved"
                        ? { workflow, form: savedArgumentForm(workflow.args) }
                        : { bundle: catalog.exportDefinition(workflow.name, workflow.scope) }) };
            }
            case "workflow_move_saved":
            case "workflow_delete_saved": {
                const catalog = new Store(await selectWorkspace(ctx, args));
                const selected = { name: requiredSavedName(args.name), scope: requireSavedScope(args.scope), ...savedExpectation(args) };
                if (name === "workflow_delete_saved")
                    return { text: json({ deleted: savedIdentity(catalog.remove(selected)) }) };
                const targetName = args.target_name === undefined ? undefined : requiredSavedName(args.target_name);
                const moved = catalog.move({ ...selected, toScope: requireSavedScope(args.to_scope), targetName });
                return { text: json({ moved: savedIdentity(moved) }) };
            }
            case "workflow_import_saved": {
                const catalog = new Store(await selectWorkspace(ctx, args));
                const imported = catalog.importDefinition(args.bundle, {
                    ...savedWriteOptions(args), name: args.name === undefined ? undefined : requiredSavedName(args.name),
                });
                return { text: json({ saved: savedSummary(imported), form: savedArgumentForm(imported.args) }) };
            }
            case "workflow_list_models":
                return { text: json(listCodexModels()) };
            case "workflow_list_runs":
                return { text: json(listRunPage(engine, args)) };
            default:
                throw new Error(`unknown tool "${name}"`);
        }
    }
    catch (err) {
        return { text: `${err.name}: ${err.message}`, isError: true };
    }
}
function requireSavedScope(scope) {
    if (scope === "project" || scope === "global")
        return scope;
    throw new Error("saved workflow scope must be project or global");
}
function requiredSavedName(name) {
    if (typeof name !== "string" || !name)
        throw new Error("saved workflow name is required");
    return name;
}
function savedExpectation(args) {
    const { expected_id: expectedId, expected_revision: expectedRevision } = args;
    if (typeof expectedId !== "string" || !expectedId || typeof expectedRevision !== "number" ||
        !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
        throw new Error("Select the saved workflow using expected_id and expected_revision.");
    }
    return { expectedId, expectedRevision };
}
function getSavedDefinition(store, args) {
    const pinned = args.expected_id !== undefined || args.expected_revision !== undefined;
    const scope = pinned || args.scope !== undefined ? requireSavedScope(args.scope) : undefined;
    return store.get(requiredSavedName(args.name), scope, pinned ? savedExpectation(args) : undefined);
}
async function scheduleSavedWorkflow(ctx, args) {
    requireWorkflowsEnabled();
    const workspace = await selectWorkspace(ctx, args);
    const catalog = new Store(workspace);
    const workflow = catalog.get(requiredSavedName(args.name), requireSavedScope(args.scope), savedExpectation(args));
    if (args.args !== undefined && (typeof args.args !== "object" || args.args === null || Array.isArray(args.args))) {
        throw new Error("args must be an object");
    }
    const schedule = prepareSchedule({
        workspace, savedWorkflow: savedIdentity(workflow), script: workflow.script, scriptPath: workflow.file,
        args: catalog.validateArgs(workflow, args.args ?? {}),
        startAt: args.start_at, everyMinutes: args.every_minutes, model: args.model, maxTokens: args.max_tokens,
    });
    const confirmation = createHmac("sha256", draftSession(ctx).secret).update("schedule:" + schedule.id).digest("hex");
    if (args.confirmation === undefined) {
        return { text: json({ prepared: true, schedule: schedulePreview(schedule), confirmation }) };
    }
    if (args.confirmation !== confirmation)
        throw new Error("Schedule confirmation does not match the current plan. Prepare it again.");
    return { text: json({ schedule: new ScheduleStore(ctx.engine).save(schedule) }) };
}
function savedWriteOptions(args) {
    const pinned = args.overwrite === true || args.expected_id !== undefined || args.expected_revision !== undefined;
    return { scope: requireSavedScope(args.scope), overwrite: args.overwrite === true,
        ...(pinned ? savedExpectation(args) : {}) };
}
function savedIdentity({ id, revision, name, scope }) {
    return { id, revision, name, scope };
}
function savedSummary(workflow) {
    return { ...savedIdentity(workflow), file: workflow.file, sourceRunId: workflow.sourceRunId };
}
function savedArgumentForm(args = {}) {
    return Object.entries(args).map(([name, decl]) => ({ name, ...decl, required: decl.required === true }));
}
async function saveWorkflow(ctx, args) {
    const sources = ["script", "script_path", "run_id"].filter((key) => args[key] !== undefined);
    if (sources.length !== 1)
        throw new Error("pass exactly one of script, script_path or run_id");
    const options = savedWriteOptions(args);
    let sourceRun;
    if (args.run_id !== undefined) {
        await callerWorkspace(ctx, args);
        sourceRun = ctx.engine.getRun(reqRunId(args));
    }
    const workspace = await selectWorkspace(ctx, sourceRun && args.workspace === undefined
        ? { workspace: sourceRun.meta.workspace } : args);
    const catalog = new Store(workspace);
    const script = sourceRun
        ? fs.readFileSync(sourceRun.meta.scriptPath, "utf8")
        : oneOf(args, "script", "script_path", (value) => fs.readFileSync(path.resolve(workspace, String(value)), "utf8"));
    if (script === undefined)
        throw new Error("a saved workflow script is required");
    if (sourceRun?.meta.scriptDigest && sourceRun.meta.scriptDigest !== sha256(script)) {
        throw new Error("The source run's script has changed since preparation. Pass an authored script to save the edited version.");
    }
    if (typeof args.description !== "string")
        throw new Error("saved workflow description is required");
    const draft = catalog.previewDefinition({
        name: requiredSavedName(args.name), description: args.description, script,
        whenToUse: args.whenToUse, args: args.args,
        sourceRunId: sourceRun?.id,
    });
    const form = savedArgumentForm(draft.args);
    if (args.preview === true) {
        if (options.expectedId)
            catalog.get(draft.name, options.scope, options);
        const compiled = compileWorkflow(path.join(workspace, draft.name + ".ts"), script, "run");
        if (!compiled.ok)
            return { text: json({ prepared: false, diagnostics: formatDiagnostics(compiled.diagnostics) }) };
        return { text: json({ prepared: true, workflow: { ...draft, scope: options.scope }, form,
                summary: { phases: compiled.phases, commands: compiled.commands } }) };
    }
    return { text: json({ saved: savedSummary(catalog.save({ ...draft, ...options })), form }) };
}
const draftSessions = new WeakMap();
function workflowMode() {
    const mode = process.env.CODEX_WF_MODE ?? "explicit";
    if (mode === "explicit" || mode === "off" || mode === "auto")
        return mode;
    throw new Error("CODEX_WF_MODE must be explicit, off or auto");
}
export function requireWorkflowsEnabled() {
    const mode = workflowMode();
    if (mode === "off")
        throw new Error("Workflows are off (CODEX_WF_MODE=off). Existing run history remains available.");
    return mode;
}
function draftSession(ctx) {
    let session = draftSessions.get(ctx);
    if (!session) {
        session = { secret: randomBytes(32), approved: new Set() };
        draftSessions.set(ctx, session);
    }
    return session;
}
function preparedScript(run) {
    if (run.meta.status !== "awaiting_confirmation") {
        throw new Error("run " + run.id + " is " + run.meta.status + ", not awaiting confirmation");
    }
    const script = fs.readFileSync(run.meta.scriptPath, "utf8");
    if (run.meta.scriptDigest && sha256(script) !== run.meta.scriptDigest) {
        throw new Error("Workflow script changed after preparation. Prepare the current script for confirmation again.");
    }
    return script;
}
const verification = "A combined patch triggers an extra read-only verification turn charged to this run. Applying it requires separate approval.";
function draftSettings(run) {
    return {
        isolation: run.meta.isolation,
        verification: run.meta.isolation && verification,
        baseHead: run.meta.baseHead,
        model: run.meta.model ?? readConfigDefaultModel() ?? null,
        maxConcurrency: run.meta.maxConcurrency,
        maxTokens: run.meta.maxTokens ?? null,
        sandbox: run.meta.sandbox,
        worldCommands: run.meta.worldCommands ?? "allow",
    };
}
function draftFingerprint(run, script, settings, compiled) {
    const writes = settings.isolation && draftWrites(run.meta.workspace, compiled ?? compileWorkflow(run.meta.scriptPath, script, "run"));
    return sha256(JSON.stringify([run.meta.workspace, script, settings, run.meta.args, run.meta.savedWorkflow ?? null, writes]));
}
function draftConfirmation(ctx, run, fingerprint) {
    return createHmac("sha256", draftSession(ctx).secret).update(JSON.stringify([run.id, fingerprint])).digest("hex");
}
function requireDraftConfirmation(ctx, run, fingerprint, supplied) {
    if (supplied !== draftConfirmation(ctx, run, fingerprint)) {
        throw new Error("Draft confirmation does not match the current script and settings. Inspect the draft and confirm again.");
    }
}
function pinDraftModel(run, model) {
    if (model === null || run.meta.model === model)
        return;
    const previous = run.meta.model;
    run.meta.model = model;
    try {
        run.saveMeta();
    }
    catch (error) {
        run.meta.model = previous;
        throw error;
    }
}
function prepareDraft(ctx, run, script, args, compiled = compileWorkflow(run.meta.scriptPath, script, "run")) {
    if (!compiled.ok)
        throw new Error(formatDiagnostics(compiled.diagnostics));
    const concurrency = args?.max_concurrency;
    if (concurrency !== undefined && (typeof concurrency !== "number" || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64)) {
        throw new Error("max_concurrency must be an integer from 1 to 64");
    }
    const requestedModel = args?.model;
    if (requestedModel !== undefined && requestedModel !== null && (typeof requestedModel !== "string" || !requestedModel.trim())) {
        throw new Error("model must be a nonempty string or null");
    }
    if (args && requestedModel === undefined && concurrency === undefined)
        throw new Error("Pass model or max_concurrency to change the draft.");
    return run.withOwnership(() => {
        const meta = run.meta;
        const model = requestedModel === null ? undefined : typeof requestedModel === "string" ? requestedModel : meta.model;
        const forecastModel = model ?? readConfigDefaultModel();
        const maxConcurrency = typeof concurrency === "number" ? concurrency : meta.maxConcurrency;
        const effectiveConcurrency = Math.min(maxConcurrency, ctx.engine.maxActiveAsks);
        const { minutes, tokens, costUSD } = estimate(compiled, script.length, effectiveConcurrency, meta.maxTokens, meta.isolation);
        let models = compiled.models;
        if (compiled.usesDefaultModel || meta.isolation)
            models = forecastModel ? [...models, forecastModel] : [];
        const historical = historicalEstimate(ctx.engine, {
            ...meta, maxConcurrency, effectiveConcurrency, model: forecastModel, models: models.length ? models : undefined,
        });
        const old = { ...meta };
        Object.assign(meta, { model, forecastModel, effectiveConcurrency, forecast: { minutes, tokens, historical }, estimatedUSD: costUSD });
        try {
            if (typeof concurrency === "number")
                run.setMaxConcurrency(concurrency);
            else
                run.saveMeta();
        }
        catch (error) {
            run.meta = old;
            throw error;
        }
        return draftView(ctx, run, script, compiled);
    });
}
function draftWrites(workspace, { writes }) {
    return writes.length ? writes.map(({ agent, paths }) => ({ agent, paths: paths && normalizeWrites(workspace, paths) })) : undefined;
}
function draftView(ctx, run, script, compiled = compileWorkflow(run.meta.scriptPath, script, "run")) {
    if (!compiled.ok)
        throw new Error(formatDiagnostics(compiled.diagnostics));
    const settings = draftSettings(run);
    const effectiveConcurrency = Math.min(settings.maxConcurrency, ctx.engine.maxActiveAsks);
    const registry = listCodexModels();
    const known = new Set(registry.models.map((item) => item.slug));
    if (registry.defaultModel)
        known.add(registry.defaultModel);
    return {
        compiled: true,
        run_id: run.id,
        name: run.meta.name,
        status: run.meta.status,
        script,
        scriptPath: run.meta.scriptPath,
        workspace: run.meta.workspace,
        settings,
        ...(run.meta.rerunOf ? { rerunOf: run.meta.rerunOf, args: run.meta.args, savedWorkflow: run.meta.savedWorkflow } : {}),
        confirmation: draftConfirmation(ctx, run, draftFingerprint(run, script, settings, compiled)),
        summary: {
            plan: run.meta.plan,
            estimate: {
                ...estimate(compiled, script.length, effectiveConcurrency, run.meta.maxTokens, settings.isolation),
                historical: run.meta.forecastModel === (settings.model ?? undefined) && run.meta.effectiveConcurrency === effectiveConcurrency
                    ? run.meta.forecast?.historical : undefined,
            },
            permissions: { subagentSandbox: settings.sandbox, worldCommands: settings.worldCommands, historyReadOnly: run.readOnly },
            phases: compiled.phases,
            commands: compiled.commands,
            namedSubagents: compiled.agentNames.length,
            roles: compiled.agentNames,
            writes: draftWrites(run.meta.workspace, compiled),
            holes: compiled.holes.map((hole) => hole.name),
            models: {
                default: run.meta.model ?? "(codex default)",
                routed: compiled.models,
                unknown: registry.available ? compiled.models.filter((model) => !known.has(model)) : undefined,
            },
        },
    };
}
async function workflowApply(ctx, args) {
    requireWorkflowsEnabled();
    const { run, workspace } = await projectRun(ctx, args);
    return run.withOwnership(() => {
        if (run.meta.status !== "completed" || run.meta.isolation !== "worktree")
            throw new Error("Select a completed worktree run.");
        if (path.relative(workspace, run.meta.workspace))
            throw new Error("Checkout path changed since the run.");
        // Admission through applyCheckedPatch is synchronous, so no writer can enter between them.
        if (args.confirmation !== undefined && ctx.engine.writeQueue.busy(workspace)) {
            throw new Error("Checkout busy. Wait for workflow writers to finish before applying the patch.");
        }
        const release = args.confirmation === undefined ? undefined
            : acquireWorkflowOwner(git(workspace, ["rev-parse", "--absolute-git-dir"]).toString().trimEnd(), "Git checkout");
        try {
            const { data, preview } = approvedPatch(run);
            const confirmation = createHmac("sha256", draftSession(ctx).secret).update("apply:" + JSON.stringify(preview)).digest("hex");
            if (args.confirmation === undefined)
                return { text: json({ ...preview, prepared: true, confirmation }) };
            if (args.confirmation !== confirmation)
                throw new Error("Patch confirmation does not match. Preview the current changes and get owner approval.");
            const { digest } = preview;
            applyCheckedPatch(run, digest, data);
            return { text: json({ run_id: run.id, applied: true, digest }) };
        }
        finally {
            release?.();
        }
    });
}
async function workflowRerun(ctx, args) {
    requireWorkflowsEnabled();
    const { run: source, workspace } = await projectRun(ctx, args);
    const { status, scriptDigest, name, model, sandbox, worldCommands, maxConcurrency, maxTokens, savedWorkflow } = source.meta;
    if (status === "awaiting_confirmation" || status === "running" || status === "waiting_holes") {
        throw new Error("Select a finished workflow run to rerun.");
    }
    const scriptPath = path.join(source.dir, "script.ts");
    if (!scriptDigest || !fs.lstatSync(scriptPath, { throwIfNoEntry: false })?.isFile()) {
        throw new Error("The source run has no regular script with a recorded digest to verify.");
    }
    const script = fs.readFileSync(scriptPath, "utf8");
    if (sha256(script) !== scriptDigest)
        throw new Error("The source run's script changed since preparation.");
    const compiled = compileWorkflow(scriptPath, script, "run");
    if (!compiled.ok)
        throw new Error(formatDiagnostics(compiled.diagnostics));
    if (worldCommands === "deny" && compiled.commands.length) {
        throw new Error("External command execution is denied for this workflow.");
    }
    draftWrites(workspace, compiled);
    const draft = ctx.engine.createRun({
        isolation: source.meta.isolation,
        name, workspace, script, model, sandbox, worldCommands, maxConcurrency, maxTokens, savedWorkflow,
        args: structuredClone(source.meta.args), rerunOf: source.id, plan: source.meta.plan,
    });
    return {
        text: json({
            ...prepareDraft(ctx, draft, script, undefined, compiled),
            next: "Show the script and settings to the user. After approval, pass the draft confirmation to workflow_start.",
        }),
    };
}
async function workflowCreate(ctx, args, plan) {
    const mode = requireWorkflowsEnabled();
    const invocation = args.invocation ?? "explicit";
    if (invocation !== "explicit" && invocation !== "auto")
        throw new Error("invocation must be explicit or auto");
    if (invocation === "auto" && mode !== "auto")
        throw new Error("Automatic draft proposals require CODEX_WF_MODE=auto");
    const { engine } = ctx;
    const workspace = await selectWorkspace(ctx, args);
    const store = new Store(workspace);
    const sources = ["script", "path", "saved"].filter((k) => args[k] !== undefined);
    if (sources.length !== 1)
        throw new Error(`pass exactly one of script / path / saved (got ${sources.length})`);
    const source = sources[0];
    let script;
    let name = typeof args.name === "string" ? args.name : undefined;
    let runArgs = args.args ?? {};
    let savedWorkflow;
    if (source === "saved") {
        const saved = args.saved;
        const wf = getSavedDefinition(store, saved);
        savedWorkflow = savedIdentity(wf);
        runArgs = store.validateArgs(wf, saved.args ?? {});
        script = wf.script;
        name = name ?? wf.name;
    }
    else if (source === "path") {
        const p = String(args.path);
        const resolved = path.resolve(workspace, p);
        script = fs.readFileSync(resolved, "utf8");
        name = name ?? path2name(resolved);
    }
    else {
        script = String(args.script);
    }
    const isolation = isolationMode(args.isolation, args.sandbox, args.world_commands);
    const draftStore = isolation ? new Store(engine.runsDir()) : store;
    if (isolation)
        assertExternalStorage(workspace, draftStore.draftsDir());
    const draftPath = draftStore.writeDraft(name ?? "workflow", script);
    const compiled = compileWorkflow(draftPath, script, "run");
    if (!compiled.ok) {
        return {
            text: json({
                compiled: false,
                diagnostics: formatDiagnostics(compiled.diagnostics),
                draftPath,
                hint: "nothing ran. Edit that file and resubmit with path (do not paste the script inline again).",
            }),
        };
    }
    const worldCommands = isolation ? "deny" : worldCommandPolicy(args.world_commands);
    if (worldCommands === "deny" && compiled.commands.length) {
        return { text: json({ compiled: false, diagnostics: "External command execution is denied for this workflow.", draftPath }) };
    }
    try {
        draftWrites(workspace, compiled);
    }
    catch (error) {
        return { text: json({ compiled: false, diagnostics: error.message, draftPath }) };
    }
    const run = engine.createRun({
        plan,
        isolation,
        worldCommands,
        name: name ?? "workflow",
        script,
        workspace,
        maxConcurrency: args.max_concurrency !== undefined ? clamp(Number(args.max_concurrency), 1, 64) : undefined,
        maxTokens: args.max_tokens !== undefined ? Math.max(1, Number(args.max_tokens)) : undefined,
        model: args.model !== undefined ? String(args.model) : undefined,
        sandbox: args.sandbox,
        args: runArgs,
        savedWorkflow,
    });
    const draft = prepareDraft(ctx, run, script, undefined, compiled);
    const settings = draft.settings;
    const fingerprint = draftFingerprint(run, script, settings, compiled);
    const session = args.use_session_consent === true && draftSession(ctx).approved.has(fingerprint);
    const shouldStart = session || (!isolation && mode === "explicit" && args.auto_confirm === true && args.use_session_consent !== true);
    if (shouldStart) {
        run.withOwnership(() => {
            if (session)
                pinDraftModel(run, settings.model);
            void run.startExecution();
        });
    }
    return {
        text: json({
            ...draft,
            status: run.meta.status,
            draftPath,
            savedWorkflow,
            args: savedWorkflow ? runArgs : undefined,
            mode,
            invocation,
            next: shouldStart
                ? "auto-confirmed and started; loop workflow_wait"
                : "Show the script and settings to the user. After approval, pass the draft confirmation to workflow_start.",
        }),
    };
}
function workflowAmend(ctx, args) {
    const { engine } = ctx;
    const old = engine.getRun(reqRunId(args));
    const prepare = () => {
        old.assertWritable();
        if (old.meta.plan && !old.meta.startedAt)
            throw new Error("An unstarted plan requires an approved draft.");
        if (old.meta.rerunOf && !old.meta.startedAt)
            throw new Error("An unstarted rerun requires an approved draft.");
        if (old.meta.isolation && !old.meta.startedAt)
            throw new Error("An isolated run requires an approved draft.");
        if (old.meta.supersededBy)
            throw new Error(`run ${old.id} was superseded by ${old.meta.supersededBy}`);
        if (!old.isLive())
            old.assertCanReplay();
        const before = fs.readFileSync(old.meta.scriptPath, "utf8");
        const script = oneOf(args, "script", "path", (value) => fs.readFileSync(path.resolve(old.meta.workspace, String(value)), "utf8"));
        if (script === before)
            throw new Error("script_unchanged: the proposed script equals the one used by the run");
        const after = script ?? before;
        const compiled = compileWorkflow(old.meta.scriptPath, after, "run");
        if (!compiled.ok) {
            return { text: json({ compiled: false, diagnostics: formatDiagnostics(compiled.diagnostics), hint: "The current run is unchanged. Fix the proposed script and prepare again." }) };
        }
        const settings = {
            name: args.name === undefined ? old.meta.name : String(args.name),
            maxConcurrency: args.max_concurrency === undefined ? old.meta.maxConcurrency : clamp(Number(args.max_concurrency), 1, 64),
            maxTokens: args.max_tokens === undefined ? old.meta.maxTokens ?? null : args.max_tokens === null ? null : Math.max(1, Number(args.max_tokens)),
            model: args.model === undefined ? old.meta.model : String(args.model),
            completedSteps: args.completed_steps === "recompute" ? "recompute" : "reuse",
            sandbox: (args.sandbox ?? old.meta.sandbox),
            worldCommands: worldCommandPolicy(args.world_commands) ?? old.meta.worldCommands ?? "allow",
        };
        isolationMode(old.meta.isolation, settings.sandbox, settings.worldCommands);
        if (settings.worldCommands === "deny" && compiled.commands.length) {
            return { text: json({ compiled: false, diagnostics: "External command execution is denied for this workflow." }) };
        }
        const plan = revisionPlan(ctx, old, "amend", before, after, settings, compiled);
        if (!approveRevision(args, plan.confirmation))
            return { text: json(plan) };
        const { minutes, tokens } = plan.estimate;
        const run = engine.amendRun(old, { script: after, ...settings, forecast: { minutes, tokens } });
        return { text: json({ amended: true, oldRun: old.id, run_id: run.id, snapshot: run.snapshot() }) };
    };
    return old.withOwnership(prepare);
}
function workflowFillHole(ctx, args) {
    const run = ctx.engine.getRun(reqRunId(args));
    const prepare = () => {
        run.assertWritable();
        const fill = oneOf(args, "script", "path", (value) => fs.readFileSync(path.resolve(run.meta.workspace, String(value)), "utf8"));
        if (fill === undefined)
            throw new Error("pass the fill body as script or path");
        const holeKey = String(args.hole ?? "");
        const hole = [...run.holesPending.values()].find((item) => item.name === holeKey || item.id === holeKey);
        if (!hole) {
            throw new Error(`run ${run.id} is ${run.meta.status} and waits at no hole "${holeKey}"; holes: ${[...run.holesPending.values()].map((item) => item.name).join(", ") || "none"}`);
        }
        const before = fs.readFileSync(run.meta.scriptPath, "utf8");
        const { source: after, spliced } = spliceHoleFills(before, { [hole.name]: fill });
        if (!spliced.includes(hole.name))
            throw new Error(`no unfilled hole named "${hole.name}" in this run's script`);
        const compiled = compileWorkflow(run.meta.scriptPath, after, "run");
        if (!compiled.ok) {
            return { text: json({ spliced: false, diagnostics: formatDiagnostics(compiled.diagnostics), hint: "The hole is still waiting. Fix the fill and prepare again." }) };
        }
        if (run.meta.worldCommands === "deny" && compiled.commands.length) {
            return { text: json({ spliced: false, diagnostics: "External command execution is denied for this workflow." }) };
        }
        const plan = revisionPlan(ctx, run, `hole:${hole.id}`, before, after, {}, compiled);
        if (!approveRevision(args, plan.confirmation))
            return { text: json(plan) };
        const result = run.fillHole(hole.name, fill, { beforeDigest: sha256(before), source: after });
        if (!result.ok)
            return { text: json({ spliced: false, diagnostics: result.diagnostics }) };
        return {
            text: json({
                spliced: true,
                hole: hole.name,
                status: run.meta.status,
                scriptPath: run.meta.scriptPath,
                note: result.restarted ? "The run replays settled steps from the journal." : "The fill was recorded. Follow the run or resume it if stopped.",
            }),
        };
    };
    return run.withOwnership(prepare);
}
function revisionPlan(ctx, run, operation, before, after, settings, compiled) {
    const original = compileWorkflow(run.meta.scriptPath, before, "run");
    if (run.meta.isolation)
        assertCleanBase(run.meta.workspace, run.meta.baseHead);
    const writes = draftWrites(run.meta.workspace, compiled);
    const baseline = {
        isolation: run.meta.isolation,
        baseHead: run.meta.baseHead,
        name: run.meta.name,
        maxConcurrency: run.meta.maxConcurrency,
        maxTokens: run.meta.maxTokens ?? null,
        model: run.meta.model,
        completedSteps: "reuse",
        sandbox: run.meta.sandbox,
        worldCommands: run.meta.worldCommands ?? "allow",
    };
    const concurrency = Math.min(Number(settings.maxConcurrency ?? run.meta.maxConcurrency), ctx.engine.maxActiveAsks);
    const cap = "maxTokens" in settings ? settings.maxTokens : run.meta.maxTokens;
    const confirmation = createHmac("sha256", draftSession(ctx).secret)
        .update(JSON.stringify([run.id, operation, run.meta.workspace, before, after, baseline, settings, writes]))
        .digest("hex");
    return {
        prepared: true,
        confirmation,
        run_id: run.id,
        workspace: run.meta.workspace,
        scriptPath: run.meta.scriptPath,
        phases: compiled.phases,
        isolation: run.meta.isolation,
        verification: run.meta.isolation && verification,
        baseHead: run.meta.baseHead,
        writes,
        estimate: estimate(compiled, after.length, concurrency, typeof cap === "number" ? cap : undefined, run.meta.isolation),
        changes: {
            diff: revisionDiff(before, after),
            commands: {
                added: compiled.commands.filter((cmd) => !original.commands.includes(cmd)),
                removed: original.commands.filter((cmd) => !compiled.commands.includes(cmd)),
                effective: compiled.commands,
            },
            models: { from: original.models, to: compiled.models },
            settings: Object.fromEntries(Object.entries(settings).filter(([key, value]) => value !== baseline[key])
                .map(([key, value]) => [key, { from: baseline[key] ?? null, to: value ?? null }])),
        },
        cache: {
            recordedSteps: run.journal.all().filter((entry) => entry.k === "ask" || entry.k === "run").length,
            note: "Recorded steps are candidates. Reuse is checked during execution.",
        },
        next: "Show the changes to the user. After approval, repeat the same call with this confirmation.",
    };
}
function revisionDiff(before, after) {
    const removed = before.split(/\r?\n/);
    const added = after.split(/\r?\n/);
    let start = 0;
    while (start < Math.min(removed.length, added.length) && removed[start] === added[start])
        start++;
    if (start === removed.length && start === added.length)
        return "";
    let oldEnd = removed.length;
    let newEnd = added.length;
    while (oldEnd > start && newEnd > start && removed[oldEnd - 1] === added[newEnd - 1]) {
        oldEnd--;
        newEnd--;
    }
    return truncate([
        `@@ line ${start + 1} @@`,
        ...removed.slice(start, oldEnd).map((line) => "- " + line),
        ...added.slice(start, newEnd).map((line) => "+ " + line),
    ].join("\n"), 16000);
}
function approveRevision(args, expected) {
    if (args.confirmation === undefined)
        return false;
    if (args.confirmation !== expected)
        throw new Error("Revision confirmation does not match these changes. Prepare and confirm the current revision.");
    return true;
}
async function workflowAnswerQuestion(ctx, args) {
    const { engine } = ctx;
    const qid = String(args.question_id ?? "");
    for (const run of engine.runs.values()) {
        if (run.isLive() && run.questionsPending.has(qid)) {
            run.answerQuestion(qid, String(args.answer));
            return { text: json({ answered: qid, run_id: run.id, snapshot: run.snapshot() }) };
        }
    }
    throw new Error(`no pending question "${qid}"; check workflow_status of the run that reported it`);
}
async function evalSnippet(ctx, args) {
    const workspace = await selectWorkspace(ctx, args);
    if ((args.code === undefined) === (args.path === undefined))
        throw new Error("pass exactly one of code / path");
    const code = args.code !== undefined ? String(args.code) : fs.readFileSync(path.resolve(workspace, String(args.path)), "utf8");
    const timeoutMs = clamp(Number(args.timeout_ms ?? 60_000), 1000, 600_000);
    const snippetPath = path.join(workspace, ".codex-workflow", "drafts", "snippet.ts");
    const compiled = compileWorkflow(snippetPath, code, "snippet");
    if (!compiled.ok) {
        return { text: json({ compiled: false, diagnostics: formatDiagnostics(compiled.diagnostics) }) };
    }
    if (compiled.commands.length && args.allow_commands !== true) {
        throw new Error("This snippet runs an external command. Show it to the user before calling with allow_commands: true.");
    }
    const snippet = { ended: false };
    const logs = [];
    const bridge = {
        log: (...values) => logs.push(values.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" ")),
        worldRun: async (cmd, cargs = [], o = {}) => {
            if (snippet.ended)
                throw new Error("Snippet already ended.");
            if (args.allow_commands !== true || !compiled.commands.includes(cmd)) {
                throw new Error("This command is not approved. Review the snippet and allow_commands setting.");
            }
            return ctx.engine.writeQueue.run({ owner: snippet, workspace }, () => { }, (_, start) => {
                start();
                return world.runCommand(world.resolveWorkspaceCwd(workspace, o.cwd ?? "."), cmd, cargs, o);
            });
        },
        filesGlob: (pattern) => world.globFiles(workspace, pattern),
        filesRead: (file, o) => world.readFileCapped(workspace, file, o?.maxBytes),
        filesGrep: (pattern, glob, o) => world.grepFiles(workspace, pattern, glob, o?.maxResults),
        filesGrepMatches: (pattern, glob, o) => world.grepMatches(workspace, pattern, glob, o?.maxResults),
        gitChanged: (base) => world.gitChangedFiles(workspace, base),
        gitStatus: () => world.gitStatus(workspace),
        gitDiff: (base) => world.gitDiff(workspace, base),
        gitLog: (o) => world.gitLog(workspace, o?.limit),
    };
    const context = realmContext(bridge);
    const execJs = buildExecSource(code);
    let timer;
    let result;
    try {
        const main = new vm.Script(execJs, { filename: snippetPath }).runInContext(context, { timeout: WORKFLOW_SYNC_TIMEOUT_MS });
        main.catch(() => undefined);
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`snippet exceeded its ${timeoutMs}ms timeout`)), timeoutMs);
        });
        result = await Promise.race([main, timeout]);
    }
    finally {
        clearTimeout(timer);
        snippet.ended = true;
        ctx.engine.writeQueue.cancel(snippet, new Error("Snippet ended before the command could start."));
    }
    return { text: json({ compiled: true, logs, result }) };
}
// --------------------------------------------------------------------- helpers
function worldCommandPolicy(value) {
    if (value === undefined || value === "allow" || value === "deny")
        return value;
    throw new Error("world_commands must be allow or deny");
}
function reqRunId(args) {
    const id = String(args.run_id ?? "");
    if (!id)
        throw new Error("run_id is required");
    return id;
}
function oneOf(args, a, b, readB) {
    if (args[a] !== undefined && args[b] !== undefined)
        throw new Error(`pass ${a} OR ${b}, never both`);
    if (args[a] !== undefined)
        return String(args[a]);
    if (args[b] !== undefined) {
        const v = readB(args[b]);
        if (v === undefined)
            throw new Error(`${b}: file not found`);
        return v;
    }
    return undefined;
}
async function callerWorkspace(ctx, args, required = false) {
    const explicit = args.workspace !== undefined || ctx.explicitWorkspace === true;
    const value = args.workspace !== undefined ? args.workspace : ctx.explicitWorkspace ? ctx.engine.workspace : (await ctx.workspaceHint?.()) ?? (ctx.pluginRoot ? undefined : ctx.engine.workspace);
    if (value === undefined)
        return undefined;
    try {
        if (typeof value !== "string" || !path.isAbsolute(value) || !fs.existsSync(value) || !fs.statSync(value).isDirectory()) {
            throw new Error("workspace must be an existing absolute working directory");
        }
        const workspace = fs.realpathSync(value);
        if (!explicit && ctx.pluginRoot) {
            const relative = path.relative(fs.realpathSync(ctx.pluginRoot), workspace);
            if (relative === "" || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))) {
                throw new Error("caller workspace is unknown: pass workspace as the absolute project working directory, not the plugin directory");
            }
        }
        ctx.engine.includeWorkspaceHistory(workspace);
        return workspace;
    }
    catch (error) {
        if (required || args.workspace !== undefined)
            throw error;
        return undefined; // history lookup does not require the caller project to still exist
    }
}
async function selectWorkspace(ctx, args) {
    const workspace = await callerWorkspace(ctx, args, true);
    if (!workspace)
        throw new Error("caller workspace is unknown: pass workspace as the absolute project working directory");
    return workspace;
}
async function projectWorkspace(ctx, args) {
    const caller = await callerWorkspace(ctx, {}, ctx.explicitWorkspace);
    if (caller && args.workspace !== undefined && (typeof args.workspace !== "string" ||
        !path.isAbsolute(args.workspace) || projectKey(args.workspace) !== projectKey(caller))) {
        throw new Error("Workspace does not match the caller project.");
    }
    return caller ?? await selectWorkspace(ctx, args);
}
async function projectRun(ctx, args, knownRun) {
    const workspace = await projectWorkspace(ctx, args);
    const run = knownRun ?? ctx.engine.getRun(reqRunId(args));
    if (projectKey(run.meta.workspace) !== projectKey(workspace))
        throw new Error("Workflow run not found in this project.");
    return { run, workspace };
}
function path2name(p) {
    const base = p.replace(/\\/g, "/").split("/").pop() ?? "workflow";
    return base.replace(/\.ts$/, "");
}
function json(v) {
    return JSON.stringify(v, null, 2);
}
export { truncate };
