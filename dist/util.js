import { createHash } from "node:crypto";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
export function writeFileAtomic(file, value) {
    const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
    const fd = openSync(temporary, "wx", 0o600);
    try {
        try {
            writeFileSync(fd, value, "utf8");
            fsyncSync(fd);
        }
        finally {
            closeSync(fd);
        }
        renameSync(temporary, file);
    }
    catch (error) {
        try {
            unlinkSync(temporary);
        }
        catch { /* Preserve the original replacement error. */ }
        throw error;
    }
}
export function sha256(text) {
    return createHash("sha256").update(text, "utf8").digest("hex");
}
export function shortHash(text, len = 8) {
    return sha256(text).slice(0, len);
}
export function newId(prefix) {
    return `${prefix}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}
export function clamp(n, min, max) {
    return Math.min(max, Math.max(min, n));
}
/** Extract the first balanced JSON object (or array) from text that may contain prose around it. */
export function extractJson(text) {
    const trimmed = text.trim();
    const direct = tryParse(trimmed);
    if (direct !== undefined)
        return direct;
    // strip markdown fences
    const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
    if (fence?.[1]) {
        const inner = tryParse(fence[1].trim());
        if (inner !== undefined)
            return inner;
    }
    // scan for the first balanced { ... } or [ ... ]
    for (const open of ["{", "["]) {
        const start = trimmed.indexOf(open);
        if (start === -1)
            continue;
        let depth = 0;
        let inStr = false;
        let esc = false;
        for (let i = start; i < trimmed.length; i++) {
            const ch = trimmed[i];
            if (esc) {
                esc = false;
                continue;
            }
            if (ch === "\\") {
                if (inStr)
                    esc = true;
                continue;
            }
            if (ch === '"')
                inStr = !inStr;
            if (inStr)
                continue;
            if (ch === open)
                depth++;
            else if (ch === (open === "{" ? "}" : "]")) {
                depth--;
                if (depth === 0) {
                    const candidate = trimmed.slice(start, i + 1);
                    const parsed = tryParse(candidate);
                    if (parsed !== undefined)
                        return parsed;
                    break;
                }
            }
        }
    }
    return undefined;
}
function tryParse(s) {
    if (!s)
        return undefined;
    try {
        return JSON.parse(s);
    }
    catch {
        return undefined;
    }
}
/** Simple promise pool: run tasks with a bounded number of concurrent slots. */
export class Pool {
    limit;
    active = 0;
    queue = [];
    constructor(limit) {
        this.limit = limit;
    }
    resize(limit) {
        this.limit = limit;
        this.wake();
    }
    wake() {
        while (this.active < this.limit && this.queue.length > 0) {
            this.active++;
            this.queue.shift()();
        }
    }
    async run(task, signal) {
        signal?.throwIfAborted();
        await new Promise((resolve, reject) => {
            const cancel = () => {
                this.queue.splice(this.queue.indexOf(ready), 1);
                reject(signal.reason);
            };
            const ready = () => {
                signal?.removeEventListener("abort", cancel);
                resolve();
            };
            signal?.addEventListener("abort", cancel, { once: true });
            this.queue.push(ready);
            this.wake();
        });
        try {
            signal?.throwIfAborted();
            return await task();
        }
        finally {
            this.active--;
            this.wake();
        }
    }
}
export class Deferred {
    promise;
    resolve;
    reject;
    settled = false;
    constructor() {
        this.promise = new Promise((resolve, reject) => {
            this.resolve = (v) => {
                this.settled = true;
                resolve(v);
            };
            this.reject = (r) => {
                this.settled = true;
                reject(r);
            };
        });
        // Mark rejections as seen so an abandoned facade promise never crashes the host process;
        // the engine tracks rejection explicitly through `settled`.
        this.promise.catch(() => { });
    }
}
export function truncate(s, max) {
    if (s.length <= max)
        return s;
    return `${s.slice(0, max)}…[+${s.length - max} chars]`;
}
/**
 * Kill a process and everything it spawned. A bare child.kill() on Windows only
 * terminates the .cmd wrapper — node grandchildren keep running (and spending tokens).
 */
export function killProcessTree(child) {
    if (typeof child.pid === "number" && child.pid > 0 && process.platform === "win32") {
        try {
            const res = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
            if (res.status === 0)
                return;
        }
        catch {
            // fall through to a direct kill
        }
    }
    try {
        child.kill("SIGKILL");
    }
    catch {
        // already gone
    }
}
