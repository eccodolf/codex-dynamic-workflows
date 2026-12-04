import * as fs from "node:fs";
import * as path from "node:path";
const CACHE_KINDS = new Set(["ask", "run", "glob", "read", "grep", "git"]);
export class Journal {
    readOnly;
    entries = [];
    cacheMap = new Map();
    fd;
    filePath;
    constructor(runDir, readOnly = false) {
        this.readOnly = readOnly;
        this.filePath = path.join(runDir, "journal.jsonl");
        if (fs.existsSync(this.filePath)) {
            const raw = fs.readFileSync(this.filePath, "utf8");
            for (const line of raw.split("\n")) {
                const trimmed = line.trim();
                if (!trimmed)
                    continue;
                try {
                    this.appendRaw(JSON.parse(trimmed));
                }
                catch {
                    // tolerate a torn final line after a crash: replay stops at the gap
                }
            }
        }
        if (!readOnly)
            this.fd = fs.openSync(this.filePath, "a");
    }
    /** Import finished work from another run's journal (AmendWorkflow). */
    static loadCache(runDir) {
        const map = new Map();
        const file = path.join(runDir, "journal.jsonl");
        if (!fs.existsSync(file))
            return map;
        for (const line of fs.readFileSync(file, "utf8").split("\n")) {
            const trimmed = line.trim();
            if (!trimmed)
                continue;
            try {
                const entry = JSON.parse(trimmed);
                if (CACHE_KINDS.has(entry.k) && "key" in entry && entry.key !== undefined) {
                    map.set(entry.key, entry);
                }
            }
            catch {
                // torn tail: ignore
            }
        }
        return map;
    }
    append(entry) {
        if (this.readOnly)
            throw new Error("legacy journal is read-only");
        this.appendRaw(entry);
        if (this.fd !== undefined) {
            fs.writeSync(this.fd, JSON.stringify(entry) + "\n");
        }
    }
    get(key) {
        return this.cacheMap.get(key);
    }
    all() {
        return this.entries;
    }
    close() {
        if (this.fd !== undefined) {
            fs.closeSync(this.fd);
            this.fd = undefined;
        }
    }
    appendRaw(entry) {
        this.entries.push(entry);
        if (CACHE_KINDS.has(entry.k) && "key" in entry && entry.key !== undefined) {
            this.cacheMap.set(entry.key, entry);
        }
    }
}
