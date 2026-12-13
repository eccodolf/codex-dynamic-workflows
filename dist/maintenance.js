import * as fs from "node:fs";
import * as path from "node:path";
import { projectKey } from "./history.js";
import { sha256 } from "./util.js";
import { assertVisibleIndex, assertWriter, git, readPatch, writerPath } from "./worktrees.js";
export function releaseCleanWriter(dir, workspace, patch) {
    const cwd = writerPath(dir, patch.agent);
    if (patch.files.length || !fs.existsSync(cwd))
        return;
    assertWriter(cwd, patch.baseHead);
    assertVisibleIndex(cwd);
    if (readPatch(dir, patch).length || git(cwd, ["status", "--porcelain", "--ignored", "--untracked-files=all", "--ignore-submodules=none"]).length)
        return;
    git(workspace, ["worktree", "remove", cwd]);
    fs.unlinkSync(cwd + ".owner");
}
const LOGS = ["live.log", "agent-output.jsonl"];
const RETAINED_STATUSES = new Set(["completed", "errored", "superseded"]);
function runLogs(dir) {
    const root = fs.realpathSync(dir);
    return LOGS.flatMap((name) => {
        const file = path.join(root, name);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        return stat?.isFile() ? [{ name, bytes: stat.size, mtime: stat.mtimeMs, inode: stat.ino }] : [];
    });
}
export function pruneRunLogs(engine, options) {
    if (!path.isAbsolute(options.project))
        throw new Error("Log retention requires an absolute project path.");
    const threshold = Date.parse(options.before);
    if (!Number.isFinite(threshold))
        throw new Error("Log retention requires a valid cutoff date.");
    const project = projectKey(options.project);
    const runs = engine.listRuns().filter(({ meta, readOnly }) => !readOnly && RETAINED_STATUSES.has(meta.status) && projectKey(meta.workspace) === project &&
        Date.parse(meta.finishedAt ?? meta.createdAt) < threshold).flatMap(({ id, dir }) => {
        const files = runLogs(dir);
        return files.length > 0 ? [{ run_id: id, files, bytes: files.reduce((total, file) => total + file.bytes, 0) }] : [];
    });
    const confirmation = sha256(JSON.stringify([project, threshold, runs]));
    if (options.confirmation === undefined)
        return { runs, confirmation, removed: 0 };
    if (options.confirmation !== confirmation)
        throw new Error("The removal confirmation is stale. Review a new preview.");
    let removed = 0;
    for (const candidate of runs) {
        const run = engine.getRun(candidate.run_id);
        run.withOwnership(() => {
            const root = fs.realpathSync(run.dir);
            const store = fs.realpathSync(engine.runsDir());
            if (path.dirname(root) !== store || path.basename(root) !== run.id || !RETAINED_STATUSES.has(run.meta.status) ||
                JSON.stringify(runLogs(root)) !== JSON.stringify(candidate.files)) {
                throw new Error("Logs for " + run.id + " changed. Review a new preview.");
            }
            for (const file of candidate.files)
                fs.unlinkSync(path.join(root, file.name));
            run.meta.logsPruned = true;
            run.saveMeta();
            removed++;
        });
    }
    return { runs, confirmation, removed };
}
