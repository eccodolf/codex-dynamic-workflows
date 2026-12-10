import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
export function codexHome(env = process.env) {
    if (env.CODEX_HOME)
        return path.resolve(env.CODEX_HOME);
    if (env.PLUGIN_ROOT && path.isAbsolute(env.PLUGIN_ROOT)) {
        const cache = path.resolve(env.PLUGIN_ROOT, "../../..");
        if (path.basename(cache) === "cache" && path.basename(path.dirname(cache)) === "plugins") {
            return path.resolve(cache, "../..");
        }
    }
    return path.join(os.homedir(), ".codex");
}
/** Resolve only the declared Codex thread, via its local workspace metadata. */
export async function codexThreadWorkspace(threadId) {
    if (typeof threadId !== "string" ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(threadId))
        return undefined;
    // shortcut: Codex state schema; use MCP workspace context directly when the host exposes it.
    const file = path.join(process.env.CODEX_SQLITE_HOME || codexHome(), "state_5.sqlite");
    if (!fs.existsSync(file))
        return undefined;
    try {
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(file, { readOnly: true });
        try {
            const row = db.prepare("SELECT cwd FROM threads WHERE id = ?").get(threadId);
            return typeof row?.cwd === "string" && path.isAbsolute(row.cwd) ? fs.realpathSync.native(row.cwd) : undefined;
        }
        finally {
            db.close();
        }
    }
    catch {
        return undefined;
    }
}
/** New history is version-independent; old directories are discovery-only, never migrated. */
export function storageOptions(workspace, pluginRoot, env = process.env) {
    const home = codexHome(env);
    const data = path.resolve(env.CODEX_WF_DATA_DIR || path.join(home, "dynamic-workflows"));
    const runsRoot = path.join(data, "runs");
    const legacy = new Set([path.join(workspace, ".codex-workflow", "runs"), path.join(pluginRoot, ".codex-workflow", "runs")]);
    const parts = path.relative(path.join(home, "plugins", "cache"), pluginRoot).split(path.sep);
    if (parts.length === 3 && parts[0] !== ".." && parts[1] === "codex-dynamic-workflows" && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(parts[2])) {
        const namespace = path.dirname(pluginRoot);
        for (const entry of fs.readdirSync(namespace, { withFileTypes: true })) {
            if (entry.isDirectory() && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(entry.name)) {
                legacy.add(path.join(namespace, entry.name, ".codex-workflow", "runs"));
            }
        }
    }
    legacy.delete(runsRoot);
    return { runsRoot, legacyRunDirs: [...legacy] };
}
