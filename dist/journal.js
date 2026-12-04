import * as fs from "node:fs";
import * as path from "node:path";
const CACHE_KINDS = new Set(["ask", "run_started", "run", "glob", "read", "grep", "git", "inspection"]);
const IMPORTED_CACHE_FILE = "imported-cache.jsonl";
export class Journal {
    readOnly;
    entries = [];
    cacheMap = new Map();
    cacheRanks = new Map();
    fd;
    closed = false;
    diskBytes = 0;
    needsSeparator = false;
    filePath;
    constructor(runDir, readOnly = false, openForAppend = true) {
        this.readOnly = readOnly;
        this.filePath = path.join(runDir, "journal.jsonl");
        if (fs.existsSync(this.filePath)) {
            const raw = fs.readFileSync(this.filePath);
            this.diskBytes = raw.length;
            this.needsSeparator = raw.length > 0 && raw[raw.length - 1] !== 0x0a;
            for (const line of raw.toString("utf8").split("\n")) {
                const trimmed = line.trim();
                if (!trimmed)
                    continue;
                try {
                    this.appendRaw(JSON.parse(trimmed));
                }
                catch {
                    // Skip damaged records while keeping the rest of the journal.
                }
            }
        }
        if (!readOnly && openForAppend)
            this.fd = fs.openSync(this.filePath, "a");
    }
    /** Finished work available to an amendment, including work inherited by its predecessor. */
    static loadCache(runDir) {
        return this.readCache(path.join(runDir, "journal.jsonl"), this.loadImportedCache(runDir));
    }
    static loadImportedCache(runDir) {
        return this.readCache(path.join(runDir, IMPORTED_CACHE_FILE));
    }
    static saveImportedCache(runDir, cache) {
        if (!cache.size)
            return;
        // Keep inherited entries out of the journal used for this run's token accounting.
        const records = Array.from(cache.values(), (entry) => JSON.stringify(entry));
        fs.writeFileSync(path.join(runDir, IMPORTED_CACHE_FILE), records.join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
    }
    static readCache(file, map = new Map()) {
        if (!fs.existsSync(file))
            return map;
        for (const line of fs.readFileSync(file, "utf8").split("\n")) {
            const trimmed = line.trim();
            if (!trimmed)
                continue;
            try {
                const entry = JSON.parse(trimmed);
                if (CACHE_KINDS.has(entry.k) && "key" in entry && entry.key !== undefined) {
                    map.delete(entry.key);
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
        if (this.closed)
            throw new Error("The run journal is closed");
        this.fd ??= fs.openSync(this.filePath, "a");
        const line = Buffer.from((this.needsSeparator ? "\n" : "") + JSON.stringify(entry) + "\n");
        let offset = 0;
        try {
            while (offset < line.length) {
                const written = fs.writeSync(this.fd, line, offset, line.length - offset);
                if (written === 0)
                    throw new Error("The run journal stopped accepting bytes.");
                offset += written;
                this.diskBytes += written;
            }
            if (entry.k === "run_started" || entry.k === "hole_fill_started")
                fs.fsyncSync(this.fd);
            this.needsSeparator = false;
            this.appendRaw(entry);
        }
        catch (error) {
            if (offset > 0)
                this.needsSeparator = line[offset - 1] !== 10;
            throw error;
        }
    }
    isCurrent() {
        return this.diskBytes === (fs.statSync(this.filePath, { throwIfNoEntry: false })?.size ?? 0);
    }
    get(key) {
        return this.cacheMap.get(key);
    }
    order(key) {
        return this.cacheRanks.get(key);
    }
    all() {
        return this.entries;
    }
    close() {
        this.closed = true;
        if (this.fd !== undefined) {
            fs.closeSync(this.fd);
            this.fd = undefined;
        }
    }
    appendRaw(entry) {
        this.entries.push(entry);
        if (CACHE_KINDS.has(entry.k) && "key" in entry && entry.key !== undefined) {
            this.cacheMap.set(entry.key, entry);
            this.cacheRanks.set(entry.key, this.entries.length - 1);
        }
    }
}
