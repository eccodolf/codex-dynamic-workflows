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
