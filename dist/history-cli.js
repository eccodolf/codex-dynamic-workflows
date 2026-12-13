import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { Engine } from "./engine.js";
import { listRunPage } from "./history.js";
import { pruneRunLogs } from "./maintenance.js";
import { exportMarkdown, exportRun } from "./run-export.js";
import { publishRun } from "./run-publish.js";
import { storageOptions } from "./storage.js";
import { ScheduleStore } from "./schedules.js";
import { requireWorkflowsEnabled } from "./tools.js";
const USAGE = [
    "Usage: codex-dynamic-workflows <command> [options]",
    "  check PATH",
    "  list [--project PATH] [--name TEXT] [--status STATUS] [--saved-workflow-id ID] [--after CURSOR] [--limit N]",
    "  status RUN_ID [--project PATH]",
    "  watch RUN_ID [--project PATH] [--timeout-ms N]",
    "  export RUN_ID [--project PATH] [--format json|markdown] [--include-output]",
    "  publish RUN_ID --destination PATH [--project PATH] [--format json|markdown] [--include result|reports] [--attachment ID[:VERSION]] [--confirmation DIGEST]",
    "  prune-logs --project PATH --before DATE [--confirmation DIGEST]",
    "  remote --help",
    "  schedule list",
    "  schedule disable SCHEDULE_ID",
    "  schedule tick",
    "With no arguments, start the stdio MCP server.",
].join("\n");
const STATUSES = new Set(["awaiting_confirmation", "running", "waiting_holes", "completed", "errored", "stopped", "superseded"]);
const TERMINAL = new Set(["completed", "errored", "stopped", "superseded"]);
const MAX_WATCH_EVENTS = 200;
const STRING = { type: "string" };
function integer(value, flag, fallback, max) {
    if (value === undefined)
        return fallback;
    const number = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1 || number > max) {
        throw new Error(flag + " must be an integer from 1 to " + max);
    }
    return number;
}
function readHistory(workspace, pluginRoot, project) {
    if (project !== undefined && !path.isAbsolute(project))
        throw new Error("project must be an absolute workspace path");
    const engine = new Engine(workspace, storageOptions(workspace, pluginRoot));
    if (project)
        engine.includeWorkspaceHistory(project);
    return engine;
}
function watchRecord(run) {
    const snapshot = run.snapshot();
    return {
        id: run.id,
        name: run.meta.name.slice(0, 256),
        status: run.meta.status,
        pauseState: run.meta.pauseState,
        execution: snapshot.execution,
        tokens: snapshot.tokens,
        cachedTokens: snapshot.cachedTokens,
        pendingHoles: run.holesPending.size,
        pendingQuestions: snapshot.questions.length,
        outputCursor: snapshot.monitor?.outputCursor,
        stopReason: run.meta.stopReason?.slice(0, 256),
    };
}
function outputLine(record) {
    return new Promise((resolve, reject) => {
        process.stdout.write(record + "\n", (error) => error ? reject(error) : resolve());
    });
}
async function watch(engine, id, timeoutMs) {
    const end = performance.now() + timeoutMs;
    let frames = 0;
    let previous;
    for (;;) {
        const current = watchRecord(engine.getRun(id));
        const terminal = TERMINAL.has(current.status);
        const line = JSON.stringify(current);
        if (line !== previous) {
            frames++;
            if (frames === MAX_WATCH_EVENTS && !terminal) {
                await outputLine(JSON.stringify({ ...current, watchEnd: "event_limit" }));
                return;
            }
            await outputLine(line);
            previous = line;
        }
        if (terminal)
            return;
        const remaining = end - performance.now();
        if (remaining <= 0) {
            await outputLine(JSON.stringify({ ...current, watchEnd: "timeout", timedOut: true }));
            return;
        }
        await delay(Math.min(250, remaining));
    }
}
export async function historyCli(argv, workspace, pluginRoot) {
    const [command, ...args] = argv;
    if (command === "remote" || command === "remote-worker") {
        const { remoteCli, remoteWorker } = await import("./remote.js");
        if (command === "remote")
            remoteCli(args);
        else
            await remoteWorker(pluginRoot);
        return;
    }
    if (command === "help" || command === "--help" || args.includes("--help")) {
        console.log(USAGE);
        return;
    }
    if (command === "check") {
        const { positionals } = parseArgs({ args, allowPositionals: true });
        if (positionals.length !== 1 || !positionals[0])
            throw new Error("check requires exactly one PATH.");
        const { checkWorkflow } = await import("./workflow-check.js");
        const result = checkWorkflow(positionals[0]);
        console.log(JSON.stringify(result, null, 2));
        if (!result.ok)
            process.exitCode = 1;
        return;
    }
    if (command === "schedule") {
        const store = new ScheduleStore(readHistory(workspace, pluginRoot));
        if (args.length === 1 && args[0] === "list") {
            console.log(JSON.stringify({ schedules: store.list() }, null, 2));
        }
        else if (args.length === 2 && args[0] === "disable") {
            console.log(JSON.stringify({ schedule: store.disable(args[1]) }, null, 2));
        }
        else if (args.length === 1 && args[0] === "tick") {
            requireWorkflowsEnabled();
            const occurrences = await store.tick();
            console.log(JSON.stringify({ occurrences }, null, 2));
            if (occurrences.some(({ state, status }) => state === "error" || status === "errored"))
                process.exitCode = 1;
        }
        else {
            throw new Error(USAGE);
        }
        return;
    }
    if (command === "prune-logs") {
        const { values } = parseArgs({ args, options: { project: STRING, before: STRING, confirmation: STRING } });
        if (!values.project || !values.before)
            throw new Error("prune-logs requires --project and --before");
        const engine = readHistory(workspace, pluginRoot, values.project);
        console.log(JSON.stringify(pruneRunLogs(engine, { project: values.project, before: values.before, confirmation: values.confirmation }), null, 2));
        return;
    }
    if (command === "publish") {
        const { values, positionals } = parseArgs({
            args, allowPositionals: true, options: {
                project: STRING, destination: STRING, format: STRING, confirmation: STRING,
                include: { type: "string", multiple: true }, attachment: { type: "string", multiple: true },
            },
        });
        const [id] = positionals;
        if (!id || positionals.length !== 1 || !values.destination)
            throw new Error("publish requires exactly one RUN_ID and --destination.");
        const run = readHistory(workspace, pluginRoot, values.project).getRun(id);
        const result = publishRun(run, {
            destination: values.destination, format: values.format ?? "json", include: values.include ?? [],
            attachments: values.attachment ?? [], confirmation: values.confirmation,
        });
        console.log(JSON.stringify(result, null, 2));
        return;
    }
    if (command === "list") {
        const { values, positionals } = parseArgs({
            args, allowPositionals: true, options: {
                project: STRING, name: STRING, status: STRING, "saved-workflow-id": STRING, after: STRING, limit: STRING,
            },
        });
        if (positionals.length)
            throw new Error("list takes options only");
        if (values.status !== undefined && !STATUSES.has(values.status))
            throw new Error("unknown workflow status: " + values.status);
        const engine = readHistory(workspace, pluginRoot, values.project);
        console.log(JSON.stringify(listRunPage(engine, {
            project: values.project, name: values.name, status: values.status, after: values.after,
            limit: integer(values.limit, "--limit", 50, 200), saved_workflow_id: values["saved-workflow-id"],
        }), null, 2));
        return;
    }
    if (command !== "status" && command !== "watch" && command !== "export")
        throw new Error(USAGE);
    const { values, positionals } = parseArgs({
        args, allowPositionals: true, options: {
            project: STRING,
            ...(command === "watch" ? { "timeout-ms": STRING } : {}),
            ...(command === "export" ? { format: STRING, "include-output": { type: "boolean" } } : {}),
        },
    });
    const [id] = positionals;
    if (!id || positionals.length !== 1)
        throw new Error(command + " requires exactly one RUN_ID");
    const engine = readHistory(workspace, pluginRoot, values.project);
    if (command === "watch") {
        const timeout = values["timeout-ms"];
        await watch(engine, id, integer(typeof timeout === "string" ? timeout : undefined, "--timeout-ms", 60_000, 600_000));
    }
    else if (command === "status") {
        console.log(JSON.stringify(engine.getRun(id).snapshot(), null, 2));
    }
    else {
        const format = values.format ?? "json";
        if (format !== "json" && format !== "markdown")
            throw new Error("format must be json or markdown");
        const report = exportRun(engine.getRun(id), values["include-output"] === true);
        if (format === "markdown")
            process.stdout.write(exportMarkdown(report));
        else
            console.log(JSON.stringify(report, null, 2));
    }
}
