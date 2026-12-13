import * as fs from "node:fs";
import * as path from "node:path";
import { executionState } from "./engine.js";
export function resolveProjectPath(file) {
    return process.platform === "win32" ? fs.realpathSync.native(file) : fs.realpathSync(file);
}
export function projectKey(project) {
    let key = path.resolve(project);
    try {
        key = resolveProjectPath(key);
    }
    catch { /* Historical projects can be offline. */ }
    return process.platform === "win32" ? key.toLowerCase() : key;
}
function modelKey({ models, model }) {
    const ids = models ?? [model];
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== "string" || !id.trim()))
        return;
    return JSON.stringify([...new Set(ids)].sort());
}
export function historicalEstimate(engine, meta) {
    const models = modelKey(meta);
    if (!models || !meta.scriptDigest)
        return;
    const project = projectKey(meta.workspace);
    const durations = [], tokens = [];
    let runs;
    try {
        runs = engine.listRuns();
    }
    catch {
        return;
    } // An offline history root must not block planning.
    for (const { meta: run } of runs) {
        if (run.status !== "completed" || run.id === meta.id || run.supersedes || run.replayedAsks ||
            run.progress?.total === 0 || run.effectiveConcurrency === null ||
            run.scriptDigest !== meta.scriptDigest || run.maxConcurrency !== meta.maxConcurrency ||
            (run.effectiveConcurrency ?? run.maxConcurrency) !== (meta.effectiveConcurrency ?? meta.maxConcurrency) ||
            modelKey(run) !== models || typeof run.workspace !== "string" || !path.isAbsolute(run.workspace) ||
            projectKey(run.workspace) !== project || typeof run.startedAt !== "string" || typeof run.finishedAt !== "string")
            continue;
        const elapsed = Date.parse(run.finishedAt) - Date.parse(run.startedAt);
        const usage = run.progress?.usage;
        if (!Number.isSafeInteger(elapsed) || elapsed < 0 || usage === undefined || !Number.isSafeInteger(usage) || usage < 0)
            continue;
        durations.push(elapsed);
        tokens.push(usage);
    }
    const count = durations.length;
    if (!count)
        return;
    durations.sort((a, b) => a - b);
    tokens.sort((a, b) => a - b);
    const p50 = Math.ceil(count * .5) - 1, p90 = Math.ceil(count * .9) - 1;
    return {
        count, p50Ms: durations[p50], p50Tokens: tokens[p50],
        ...(count >= 10 ? { p90Ms: durations[p90], p90Tokens: tokens[p90] } : {}),
    };
}
export function listRunPage(engine, filters = {}) {
    const project = filters.project;
    if (project !== undefined && (typeof project !== "string" || !path.isAbsolute(project))) {
        throw new Error("project must be an absolute workspace path");
    }
    const normalizedProject = typeof project === "string" ? projectKey(project) : undefined;
    const name = typeof filters.name === "string" ? filters.name.toLowerCase().trim() : "";
    const status = filters.status;
    const savedWorkflowId = filters.saved_workflow_id;
    if (savedWorkflowId !== undefined && (typeof savedWorkflowId !== "string" || !savedWorkflowId.trim())) {
        throw new Error("saved_workflow_id must be a nonempty id");
    }
    const limit = filters.limit;
    if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 200)) {
        throw new Error("limit must be an integer from 1 to 200");
    }
    if (filters.after !== undefined && limit === undefined)
        throw new Error("after requires a page limit");
    const runs = engine.listRuns();
    const after = filters.after === undefined ? -1 : runs.findIndex((entry) => entry.id === filters.after);
    if (filters.after !== undefined && after < 0)
        throw new Error("Unknown history cursor. Start from the first page.");
    const matched = runs.slice(after + 1).filter(({ meta }) => (!normalizedProject || projectKey(meta.workspace) === normalizedProject) &&
        (!name || meta.name.toLowerCase().includes(name)) &&
        (status === undefined || meta.status === status) &&
        (savedWorkflowId === undefined || meta.savedWorkflow?.id === savedWorkflowId));
    const page = typeof limit === "number" ? matched.slice(0, limit) : matched;
    return {
        runs: page.map(({ id, meta, dir, readOnly }) => {
            const local = engine.runs.get(id);
            const live = local?.isLive() ? local : undefined;
            return {
                id,
                name: meta.name,
                status: meta.status,
                pauseState: meta.pauseState,
                workspace: meta.workspace,
                readOnly,
                execution: executionState(dir, meta.status, !!live, readOnly),
                createdAt: meta.createdAt,
                estimatedUSD: meta.estimatedUSD ?? live?.meta.estimatedUSD,
                progress: live?.progress() ?? meta.progress,
                savedWorkflow: meta.savedWorkflow,
                supersedes: meta.supersedes,
                supersededBy: meta.supersededBy,
                rerunOf: meta.rerunOf,
            };
        }),
        nextCursor: page.length < matched.length ? page.at(-1)?.id ?? null : null,
    };
}
