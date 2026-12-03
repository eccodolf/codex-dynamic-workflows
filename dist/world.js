import * as fs from "node:fs";
import * as path from "node:path";
import spawn from "cross-spawn";
import { minimatch } from "minimatch";
import { killProcessTree } from "./util.js";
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
export function runCommand(cwd, cmd, args, opts = {}) {
    const timeoutMs = Math.min(opts.timeoutMs ?? 300_000, 1_800_000);
    const mode = opts.output ?? "capture";
    return new Promise((resolve, reject) => {
        const child = spawn(cmd, args, { cwd, shell: false, windowsHide: true });
        let settled = false;
        let stdout = "";
        let stderr = "";
        let overCap = false;
        const timer = setTimeout(() => {
            if (!settled) {
                killProcessTree(child);
                finish(new WorldError("Timeout", `world.run("${cmd}", …) exceeded its ${timeoutMs}ms timeout`));
            }
        }, timeoutMs);
        const collect = (buf, isStdout) => {
            if (mode === "discard")
                return;
            const chunk = buf.toString("utf8");
            if (mode === "capture") {
                if (isStdout)
                    stdout += chunk;
                else
                    stderr += chunk;
                if (stdout.length + stderr.length > CAPS.output)
                    overCap = true;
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
            clearTimeout(timer);
            if (!settled) {
                if (overCap) {
                    finish(new WorldError("OutputCap", `world.run("${cmd}", …) produced more than the 16 MiB output cap; pass { output: "discard" } or { output: { tail: N } }`));
                }
                else {
                    finish(null, { exitCode: code ?? -1, stdout, stderr });
                }
            }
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
        const lines = text.split("\n");
        for (let i = 0; i < lines.length; i++) {
            if (regex.test(lines[i])) {
                results.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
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
        const diff = git(cwd, ["diff", "--name-only", `${base}...HEAD`]);
        out.push(...diff.split("\n"));
    }
    const status = git(cwd, ["status", "--porcelain"]);
    for (const line of status.split("\n")) {
        if (line.length < 4)
            continue;
        // XY + space + path; do NOT trim first — the leading space is the X column
        let filePart = line.slice(3);
        // rename lines look like "R  old -> new": the new path is what exists
        const arrow = filePart.indexOf(" -> ");
        if (arrow >= 0)
            filePart = filePart.slice(arrow + 4);
        out.push(filePart.trim());
    }
    const cleaned = [...new Set(out.map((p) => p.split(path.sep).join("/")).filter((p) => p.length > 0))];
    if (cleaned.length > CAPS.glob) {
        throw new WorldError("ResultCap", `git.changedFiles() returned ${cleaned.length} paths over the ${CAPS.glob} cap`);
    }
    return cleaned.sort();
}
function git(cwd, args) {
    const res = spawn.sync("git", args, { cwd, encoding: "utf8", windowsHide: true });
    if (res.error) {
        throw new WorldError("SpawnError", `git ${args[0]} failed to start: ${res.error.message} (outside a repository?)`);
    }
    if (res.status !== 0) {
        throw new WorldError("SpawnError", `git ${args.join(" ")} exited ${res.status}: ${String(res.stderr ?? res.stdout ?? "").slice(0, 500)}`);
    }
    return String(res.stdout ?? "");
}
export function resolveInside(cwd, file) {
    const resolved = path.resolve(cwd, file);
    const rel = path.relative(cwd, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new WorldError("PathEscape", `"${file}" escapes the workspace; paths stay inside it`);
    }
    return resolved;
}
