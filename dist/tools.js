import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { realmContext } from "./engine.js";
import { Store } from "./store.js";
import { compileWorkflow, formatDiagnostics } from "./compiler.js";
import { buildExecSource } from "./transform.js";
import * as world from "./world.js";
import { listCodexModels } from "./models.js";
import { WorkflowViewer } from "./viewer.js";
import { clamp, truncate } from "./util.js";
const str = (description) => ({ type: "string", description });
const int = (description) => ({ type: "integer", description });
const workspaceField = str("Absolute existing project working directory from the calling Codex session, NOT the plugin/skill directory. All relative paths and commands use it. Pass it explicitly when the caller root is unknown.");
const historyWorkspaceField = str("Optional absolute project directory for discovering read-only legacy project-local history. Does not change a run's recorded workspace.");
export const TOOLS = [
    {
        name: "workflow_create",
        description: "Compile a dynamic-workflow script and prepare a run (the user must confirm before workflow_start). " +
            "The script is TypeScript orchestrating subagents: agent().ask<T>(), phase(), world.run() gates, files/git reads, channels, holes. " +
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
                        args: { type: "object", description: "Values for the arguments the workflow declares.", additionalProperties: true },
                    },
                    required: ["name"],
                },
                args: { type: "object", description: "Values for arguments a `path` script reads off `args`.", additionalProperties: true },
                max_concurrency: int("Upper bound on subagents working at once. Only when the user asks to limit parallelism."),
                max_tokens: int("Total token budget for the run (input+output across asks). When spent exceeds the cap the run stops as budget_exceeded; raise the cap with workflow_amend to continue from the journal."),
                model: str("Model for the subagents, the name the user used. Only when the user asks."),
                sandbox: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"], description: "Codex sandbox for subagent sessions. Default workspace-write." },
                auto_confirm: { type: "boolean", description: "Start immediately without the confirmation step — only when the user has already approved this exact script in chat." },
            },
            additionalProperties: false,
        },
    },
    {
        name: "workflow_start",
        description: "Start a prepared run after the user confirmed it. Takes the run_id from workflow_create.",
        inputSchema: { type: "object", properties: { run_id: str("Run id from workflow_create.") }, required: ["run_id"], additionalProperties: false },
    },
    {
        name: "workflow_status",
        description: "Instant snapshot of one run: status, phases, pending holes and questions, log tail, reported items, artifacts, final result or error. " +
            "Never waits. Terminal states: completed / errored (amend it) / stopped (resume it) / superseded (read the successor).",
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
        name: "workflow_stop",
        description: "Stop a running or waiting run. It becomes `stopped` and can be resumed with workflow_resume or revised with workflow_amend.",
        inputSchema: { type: "object", properties: { run_id: str("Run id."), reason: str("Why it is being stopped, for the journal.") }, required: ["run_id"], additionalProperties: false },
    },
    {
        name: "workflow_resume",
        description: "Resume a stopped run under the same id: settled steps replay from the journal without spending tokens, unfinished ones dispatch again.",
        inputSchema: { type: "object", properties: { run_id: str("Run id.") }, required: ["run_id"], additionalProperties: false },
    },
    {
        name: "workflow_amend",
        description: "Revise a run (errored, completed, stopped, or still running): a NEW run starts, imports the old one's finished work as cache, and only what changed is paid for again. " +
            "The cache hits when subagent names stay the same and ask texts stay byte-identical. Pass `script` (whole revised script) or `path` (the run's script file, edited in place), never both; omit both to keep the script and change only settings.",
        inputSchema: {
            type: "object",
            properties: {
                run_id: str("Run to revise."),
                script: str("The whole revised script, inline. This OR path, never both."),
                path: str("The revised script's file, usually the run's own script file edited in place. This OR script, never both."),
                name: str("Display label for the new run."),
                max_concurrency: int("New concurrency limit; omit to keep."),
                max_tokens: int("New total token budget; omit to keep, null to remove the cap."),
                model: str("New subagent model; omit to keep."),
                sandbox: { type: "string", enum: ["read-only", "workspace-write", "danger-full-access"], description: "New sandbox; omit to keep." },
            },
            required: ["run_id"],
            additionalProperties: false,
        },
    },
    {
        name: "workflow_fill_hole",
        description: "Supply the body of a hole a run is waiting at. Write ONLY the statements of the hole's function (no hole() call, no arrow); they are compiled WHERE THE HOLE STANDS and see every binding declared before it. " +
            "Return a value of the hole's type, or end with a new tail hole. The run replays: settled steps come from the journal at no cost.",
        inputSchema: {
            type: "object",
            properties: {
                run_id: str("Run waiting at the hole."),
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
        description: "Answer a blocking question a subagent escalated (id looks like dwfq-…, from workflow_status). The answer becomes the result of that ask, verbatim; only the asking subagent was parked, the rest of the run kept going.",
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
            properties: { workspace: workspaceField, code: str("The snippet, inline. This OR path."), path: str("A file holding the snippet. This OR code. Relative to workspace."), timeout_ms: int("Default 60000, max 600000.") },
            additionalProperties: false,
        },
    },
    {
        name: "workflow_save",
        description: "Save a workflow script with metadata so it can be run later by name. NEVER call unsolicited: it writes into the user's repository.",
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
                script: str("The script body, inline. This OR script_path."),
                script_path: str("A file holding the script body, usually a draft. This OR script."),
                overwrite: { type: "boolean", description: "Replace an existing saved workflow of the same name." },
            },
            required: ["name", "description", "scope"],
            additionalProperties: false,
        },
    },
    {
        name: "workflow_list_saved",
        description: "List saved workflow definitions in the caller workspace (project `.codex-workflow/saved/` shadows global `~/.codex-workflow/saved/`).",
        inputSchema: { type: "object", properties: { workspace: workspaceField }, additionalProperties: false },
    },
    {
        name: "workflow_list_models",
        description: "List the models this codex install can use, for free: read from codex's own local registry (~/.codex/models_cache.json), with the config.toml default marked. " +
            "Use it before writing model routing tables — the slugs here are exactly what `-m` and model() accept.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
        name: "workflow_list_runs",
        description: "List the persistent run history and read-only legacy histories, newest first: id, name, status, workspace, when created.",
        inputSchema: { type: "object", properties: { workspace: historyWorkspaceField }, additionalProperties: false },
    },
];
export async function callTool(ctx, name, args) {
    const { engine, store } = ctx;
    try {
        if (["workflow_start", "workflow_status", "workflow_view", "workflow_wait", "workflow_stop", "workflow_resume", "workflow_amend", "workflow_fill_hole", "workflow_answer_question", "workflow_list_runs"].includes(name))
            await callerWorkspace(ctx, args);
        switch (name) {
            case "workflow_create":
                return await workflowCreate(ctx, args);
            case "workflow_start": {
                const run = engine.getRun(reqRunId(args));
                run.assertWritable();
                if (run.meta.status !== "awaiting_confirmation")
                    throw new Error(`run ${run.id} is ${run.meta.status}, not awaiting confirmation`);
                void run.startExecution();
                return { text: json({ started: true, snapshot: run.snapshot() }) };
            }
            case "workflow_status":
                return { text: json(engine.getRun(reqRunId(args)).snapshot()) };
            case "workflow_view": {
                const runId = reqRunId(args);
                ctx.viewer ??= new WorkflowViewer(engine);
                return { text: json({ run_id: runId, url: await ctx.viewer.open(runId) }) };
            }
            case "workflow_wait": {
                const run = engine.getRun(reqRunId(args));
                const timeoutMs = clamp(Number(args.timeout_ms ?? 120_000), 1000, 600_000);
                const before = `${run.meta.status}|${run.holesPending.size}|${run.questionsPending.size}`;
                await run.waitChange(timeoutMs);
                const after = `${run.meta.status}|${run.holesPending.size}|${run.questionsPending.size}`;
                const snap = run.snapshot();
                snap.timedOut = before === after;
                return { text: json(snap) };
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
            case "workflow_amend":
                return await workflowAmend(ctx, args);
            case "workflow_fill_hole":
                return await workflowFillHole(ctx, args);
            case "workflow_answer_question":
                return await workflowAnswerQuestion(ctx, args);
            case "workflow_eval_snippet":
                return await evalSnippet(ctx, args);
            case "workflow_save": {
                const workspace = await selectWorkspace(ctx, args);
                const store = new Store(workspace);
                const script = oneOf(args, "script", "script_path", (v) => {
                    const file = path.resolve(workspace, String(v));
                    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
                });
                if (!script)
                    throw new Error("pass script (inline) or script_path, never both");
                const saved = store.save({
                    name: String(args.name),
                    description: String(args.description),
                    whenToUse: args.whenToUse ? String(args.whenToUse) : undefined,
                    args: args.args,
                    script,
                    scope: args.scope === "global" ? "global" : "project",
                    overwrite: args.overwrite === true,
                });
                return { text: json({ saved: { name: saved.name, scope: saved.scope, file: saved.file } }) };
            }
            case "workflow_list_saved":
                return { text: json(new Store(await selectWorkspace(ctx, args)).list()) };
            case "workflow_list_models":
                return { text: json(listCodexModels()) };
            case "workflow_list_runs":
                return {
                    text: json({
                        runs: engine.listRuns().map((r) => ({ id: r.id, name: r.meta.name, status: r.meta.status, workspace: r.meta.workspace, readOnly: r.readOnly, createdAt: r.meta.createdAt, supersededBy: r.meta.supersededBy })),
                    }),
                };
            default:
                throw new Error(`unknown tool "${name}"`);
        }
    }
    catch (err) {
        return { text: `${err.name}: ${err.message}`, isError: true };
    }
}
async function workflowCreate(ctx, args) {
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
    if (source === "saved") {
        const saved = args.saved;
        const wf = store.get(saved.name, saved.scope);
        if (saved.args) {
            store.validateArgs(wf, saved.args);
            runArgs = { ...saved.args };
        }
        else {
            store.validateArgs(wf, {});
        }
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
    const draftPath = store.writeDraft(name ?? "workflow", script);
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
    const run = engine.createRun({
        name: name ?? "workflow",
        script,
        workspace,
        maxConcurrency: args.max_concurrency !== undefined ? clamp(Number(args.max_concurrency), 1, 64) : undefined,
        maxTokens: args.max_tokens !== undefined ? Math.max(1, Number(args.max_tokens)) : undefined,
        model: args.model !== undefined ? String(args.model) : undefined,
        sandbox: args.sandbox,
        args: runArgs,
        autoStart: args.auto_confirm === true,
    });
    return {
        text: json({
            compiled: true,
            run_id: run.id,
            status: run.meta.status,
            draftPath,
            summary: {
                phases: compiled.phases,
                commands: compiled.commands,
                namedSubagents: compiled.agentNames.length,
                holes: compiled.holes.map((h) => h.name),
                // what the run would bill: the default model and every id the script routes to.
                // Model ids are exactly what the user passes to codex -m; a typo fails on the
                // first ask with codex's own error in the run's error.
                models: {
                    default: args.model !== undefined ? String(args.model) : "(codex default)",
                    routed: compiled.models,
                    unknown: (() => {
                        const registry = listCodexModels();
                        if (!registry.available)
                            return undefined; // no registry: skip rather than cry wolf
                        const known = new Set(registry.models.map((m) => m.slug));
                        if (registry.defaultModel)
                            known.add(registry.defaultModel);
                        const unknown = compiled.models.filter((m) => !known.has(m));
                        return unknown.length > 0 ? unknown : [];
                    })(),
                },
            },
            next: args.auto_confirm === true
                ? "auto-confirmed and started; loop workflow_wait"
                : "show the user the phases and the command set and get their approval, then call workflow_start. Do not start without it.",
        }),
    };
}
async function workflowAmend(ctx, args) {
    const { engine } = ctx;
    const old = engine.getRun(reqRunId(args));
    old.assertWritable();
    if (args.script !== undefined && args.path !== undefined)
        throw new Error("pass script OR path, never both");
    let script;
    if (args.script !== undefined) {
        script = String(args.script);
        if (script === fs.readFileSync(old.meta.scriptPath, "utf8")) {
            throw new Error("script_unchanged: the script still equals what the run ran — your Edit did not land");
        }
    }
    else if (args.path !== undefined) {
        const p = String(args.path);
        const resolved = path.resolve(old.meta.workspace, p);
        const text = fs.readFileSync(resolved, "utf8");
        if (old.meta.scriptPath && text === fs.readFileSync(old.meta.scriptPath, "utf8")) {
            throw new Error("script_unchanged: the file still equals what the run ran — your Edit did not land");
        }
        script = text;
    }
    if (script !== undefined) {
        const compiled = compileWorkflow(old.meta.scriptPath, script, "run");
        if (!compiled.ok) {
            return { text: json({ compiled: false, diagnostics: formatDiagnostics(compiled.diagnostics), hint: "nothing was stopped and nothing was created; fix the script and amend again" }) };
        }
    }
    const run = engine.amendRun(old, {
        script,
        name: args.name !== undefined ? String(args.name) : undefined,
        maxConcurrency: args.max_concurrency !== undefined ? clamp(Number(args.max_concurrency), 1, 64) : undefined,
        maxTokens: args.max_tokens === null ? undefined : args.max_tokens !== undefined ? Math.max(1, Number(args.max_tokens)) : undefined,
        model: args.model !== undefined ? String(args.model) : undefined,
        sandbox: args.sandbox,
    });
    return { text: json({ amended: true, oldRun: old.id, run_id: run.id, snapshot: run.snapshot() }) };
}
async function workflowFillHole(ctx, args) {
    const { engine } = ctx;
    const run = engine.getRun(reqRunId(args));
    run.assertWritable();
    if (args.script !== undefined && args.path !== undefined)
        throw new Error("pass script OR path, never both");
    let fill = "";
    if (args.path !== undefined)
        fill = fs.readFileSync(path.resolve(run.meta.workspace, String(args.path)), "utf8");
    else if (args.script !== undefined)
        fill = String(args.script);
    else
        throw new Error("pass the fill body as script or path");
    const holeKey = String(args.hole ?? "");
    const hole = [...run.holesPending.values()].find((h) => h.name === holeKey || h.id === holeKey);
    if (!hole) {
        throw new Error(`run ${run.id} is ${run.meta.status} and waits at no hole "${holeKey}"; holes: ${[...run.holesPending.values()].map((h) => h.name).join(", ") || "none"}`);
    }
    const result = run.fillHole(hole.name, fill);
    if (!result.ok) {
        return {
            text: json({
                spliced: false,
                diagnostics: result.diagnostics,
                hint: "nothing was spliced and the hole still waits; fix the fill and resubmit with path",
            }),
        };
    }
    return {
        text: json({
            spliced: true,
            hole: hole.name,
            status: run.meta.status,
            scriptPath: run.meta.scriptPath,
            note: "the run replays: settled steps come from the journal at no cost; loop workflow_wait",
        }),
    };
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
    const logs = [];
    const bridge = {
        log: (...values) => logs.push(values.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" ")),
        worldRun: (cmd, cargs = [], o = {}) => world.runCommand(path.resolve(workspace, o.cwd ?? "."), cmd, cargs, o),
        filesGlob: (pattern) => world.globFiles(workspace, pattern),
        filesRead: (file, o) => world.readFileCapped(workspace, file, o?.maxBytes),
        filesGrep: (pattern, glob, o) => world.grepFiles(workspace, pattern, glob, o?.maxResults),
        gitChanged: (base) => world.gitChangedFiles(workspace, base),
    };
    const context = realmContext(bridge);
    const execJs = buildExecSource(code);
    const main = new vm.Script(execJs, { filename: snippetPath }).runInContext(context);
    main.catch(() => undefined);
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`snippet exceeded its ${timeoutMs}ms timeout`)), timeoutMs);
    });
    let result;
    try {
        result = await Promise.race([main, timeout]);
    }
    finally {
        clearTimeout(timer);
    }
    return { text: json({ compiled: true, logs, result }) };
}
// --------------------------------------------------------------------- helpers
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
function path2name(p) {
    const base = p.replace(/\\/g, "/").split("/").pop() ?? "workflow";
    return base.replace(/\.ts$/, "");
}
function json(v) {
    return JSON.stringify(v, null, 2);
}
export { truncate };
