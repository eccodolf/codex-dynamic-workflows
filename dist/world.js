import * as fs from "node:fs";
import * as path from "node:path";
import spawn from "cross-spawn";
import { minimatch } from "minimatch";
import { killProcessTree, sha256 } from "./util.js";
/** World errors are values the script can branch on only when the world failed to answer. */
export class WorldError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = "WorldError";
    }
}
export const CAPS = {
    output: 16 * 1024 * 1024,
    glob: 5000,
    read: 2 * 1024 * 1024,
    grepFile: 8 * 1024 * 1024,
};
export function effectiveRunOptions(opts = {}) {
    const timeout = Math.min(opts.timeoutMs ?? 300_000, 1_800_000);
    let output = opts.output ?? "capture";
    if (typeof output === "object") {
        const tail = Math.trunc(output.tail);
        if (tail === Infinity)
            output = "capture";
        else
            output = tail > 0 ? { tail } : "discard";
    }
    return { timeoutMs: timeout >= 1 ? Math.trunc(timeout) : 1, output };
}
export function runCommand(cwd, cmd, args, opts = {}, onSpawn) {
    const { timeoutMs, output: mode } = effectiveRunOptions(opts);
    return new Promise((resolve, reject) => {
        const child = spawn(cmd, args, { cwd, shell: false, windowsHide: true });
        onSpawn?.(child);
        let settled = false;
        let stdout = "";
        let stderr = "";
        let outputBytes = 0;
        const timer = setTimeout(() => {
            if (!settled) {
                killProcessTree(child);
                finish(new WorldError("Timeout", `world.run("${cmd}", …) exceeded its ${timeoutMs}ms timeout`));
            }
        }, timeoutMs);
        const collect = (buf, isStdout) => {
            if (settled || mode === "discard")
                return;
            if (mode === "capture") {
                outputBytes += buf.length;
                if (outputBytes > CAPS.output) {
                    finish(new WorldError("OutputCap", `world.run("${cmd}", …) produced more than the 16 MiB output cap; pass { output: "discard" } or { output: { tail: N } }`));
                    killProcessTree(child);
                    return;
                }
            }
            const chunk = buf.toString("utf8");
            if (mode === "capture") {
                if (isStdout)
                    stdout += chunk;
                else
                    stderr += chunk;
            }
            else {
                const tail = mode.tail;
                if (isStdout)
                    stdout = (stdout + chunk).slice(-tail);
                else
                    stderr = (stderr + chunk).slice(-tail);
            }
        };
        child.stdout?.on("data", (b) => collect(b, true));
        child.stderr?.on("data", (b) => collect(b, false));
        child.on("error", (err) => {
            if (!settled)
                finish(new WorldError("SpawnError", `world.run("${cmd}") failed to start: ${err.message}`));
        });
        child.on("close", (code) => {
            if (!settled)
                finish(null, { exitCode: code ?? -1, stdout, stderr });
        });
        function finish(err, result) {
            settled = true;
            clearTimeout(timer);
            if (err)
                reject(err);
            else
                resolve(result);
        }
    });
}
export function globFiles(cwd, pattern) {
    const all = walk(cwd, cwd, 0);
    const matched = all.filter((rel) => minimatch(rel, pattern, { dot: false }));
    if (matched.length > CAPS.glob) {
        throw new WorldError("ResultCap", `files.glob("${pattern}") matched ${matched.length} paths over the ${CAPS.glob} cap — narrow the pattern (caps reject rather than truncate)`);
    }
    return matched.sort();
}
function walk(root, dir, depth) {
    if (depth > 32)
        return [];
    const out = [];
    let dirents;
    try {
        dirents = fs.readdirSync(dir, { withFileTypes: true });
    }
    catch {
        return out;
    }
    for (const d of dirents) {
        if (d.name === ".git" || d.name === "node_modules" || d.name.startsWith(".codex-workflow"))
            continue;
        const full = path.join(dir, d.name);
        const rel = path.relative(root, full).split(path.sep).join("/");
        if (d.isDirectory())
            out.push(...walk(root, full, depth + 1));
        else if (d.isFile())
            out.push(rel);
    }
    return out;
}
export function readFileCapped(cwd, file, maxBytes = CAPS.read) {
    const resolved = resolveInside(cwd, file);
    const stat = fs.statSync(resolved);
    if (stat.size > maxBytes) {
        throw new WorldError("ReadCap", `files.read("${file}") is ${stat.size} bytes over the ${maxBytes} cap`);
    }
    return fs.readFileSync(resolved, "utf8");
}
export function grepFiles(cwd, pattern, glob, maxResults = 100) {
    return grepMatches(cwd, pattern, glob, maxResults).map((item) => `${item.path}:${item.line}: ${item.text.trim()}`);
}
export function grepMatches(cwd, pattern, glob, maxResults = 100) {
    const regex = new RegExp(pattern);
    const files = globFiles(cwd, glob);
    const results = [];
    for (const rel of files) {
        const full = path.join(cwd, rel);
        let stat;
        try {
            stat = fs.statSync(full);
        }
        catch {
            continue;
        }
        if (stat.size > CAPS.grepFile)
            continue;
        const buf = fs.readFileSync(full);
        if (buf.subarray(0, 8000).includes(0))
            continue; // skip binaries
        const text = buf.toString("utf8");
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
            if (regex.test(lines[i])) {
                results.push({ path: rel, line: i + 1, text: lines[i] });
                if (results.length > maxResults) {
                    throw new WorldError("ResultCap", `files.grep("${pattern}", "${glob}") overran the ${maxResults} result cap — narrow the glob (caps reject rather than truncate)`);
                }
            }
        }
    }
    return results;
}
export function gitChangedFiles(cwd, base) {
    const out = [];
    if (base) {
        const diff = git(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", `${commitRef(cwd, base)}...HEAD`, "--"]);
        out.push(...diff.split("\0"));
    }
    out.push(...gitStatus(cwd).map((entry) => entry.path));
    const cleaned = [...new Set(out.map((p) => p.split(path.sep).join("/")).filter((p) => p.length > 0))];
    if (cleaned.length > CAPS.glob) {
        throw new WorldError("ResultCap", `git.changedFiles() returned ${cleaned.length} paths over the ${CAPS.glob} cap`);
    }
    return cleaned.sort();
}
export function gitStatus(cwd) {
    const records = git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]).split("\0");
    const result = [];
    for (let index = 0; index < records.length; index++) {
        const record = records[index];
        if (record.length < 4)
            continue;
        const staged = record[0];
        const working = record[1];
        const entry = { staged, working, path: record.slice(3) };
        if (staged === "R" || working === "R" || staged === "C" || working === "C") {
            entry.originalPath = records[++index];
        }
        result.push(entry);
    }
    return result;
}
/** Compare bounded Git working inputs on a new amendment, while keeping same-run replay stable. */
export function gitWorkspaceFingerprint(cwd) {
    if (!fs.existsSync(path.join(cwd, ".git")))
        return undefined;
    try {
        const status = gitStatus(cwd);
        if (status.length > 128)
            return null;
        const head = git(cwd, ["status", "--porcelain=v2", "--branch", "--untracked-files=no"]).split("\n", 1)[0];
        const staged = git(cwd, ["diff", "--cached", "--raw", "--full-index", "-z", "--no-ext-diff", "--no-textconv", "--"]);
        let remaining = 4 * 1024 * 1024;
        const content = [];
        for (const entry of status) {
            const file = resolveInside(cwd, entry.path);
            const stat = fs.lstatSync(file, { throwIfNoEntry: false });
            if (stat?.isSymbolicLink()) {
                content.push([entry.path, sha256(fs.readlinkSync(file))]);
            }
            else if (stat?.isFile()) {
                if (stat.size > remaining)
                    return null;
                remaining -= stat.size;
                content.push([entry.path, sha256(fs.readFileSync(resolveWorkspaceCwd(cwd, entry.path)).toString("base64"))]);
            }
        }
        return sha256(JSON.stringify([head, staged, status, content]));
    }
    catch {
        return null;
    }
}
export function gitDiff(cwd, base = "HEAD") {
    return git(cwd, ["diff", "--no-ext-diff", "--no-textconv", commitRef(cwd, base), "--"]);
}
export function gitLog(cwd, limit = 20) {
    const count = Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.trunc(limit))) : 20;
    const fields = git(cwd, ["log", "-z", "--format=%H%x00%s", "-n", String(count), "--"]).split("\0");
    const commits = [];
    for (let index = 0; index + 1 < fields.length; index += 2) {
        commits.push({ commit: fields[index], subject: fields[index + 1] });
    }
    return commits;
}
function commitRef(cwd, ref) {
    return git(cwd, ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]).trim();
}
function git(cwd, args) {
    const res = spawn.sync("git", ["-c", "core.fsmonitor=false", ...args], { cwd, encoding: "utf8", windowsHide: true, timeout: 5000 });
    if (res.error) {
        throw new WorldError("SpawnError", `git ${args[0]} failed to start: ${res.error.message} (outside a repository?)`);
    }
    if (res.status !== 0) {
        throw new WorldError("SpawnError", `git ${args.join(" ")} exited ${res.status}: ${String(res.stderr ?? res.stdout ?? "").slice(0, 500)}`);
    }
    return String(res.stdout ?? "");
}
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
export function resolveWorkspaceCwd(workspace, cwd) {
    const within = resolveInside(workspace, cwd);
    return resolveInside(fs.realpathSync(workspace), fs.realpathSync(within));
}
export function resolveInside(cwd, file) {
    const resolved = path.resolve(cwd, file);
    const rel = path.relative(cwd, resolved);
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
        throw new WorldError("PathEscape", `"${file}" escapes the workspace; paths stay inside it`);
    }
    return resolved;
}
