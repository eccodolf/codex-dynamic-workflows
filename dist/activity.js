import * as fs from "node:fs";
import * as path from "node:path";
import { newId, shortHash, truncate } from "./util.js";
export function mergeUsage(target, event) {
    for (const key of ["tokens", "cachedTokens"]) {
        const value = event[key];
        if (value !== undefined && Number.isSafeInteger(value) && value >= 0)
            target[key] = Math.max(target[key] ?? 0, value);
    }
}
const ACTIVE = new Set(["queued", "starting", "running", "waiting_question", "retrying", "unknown"]);
const KINDS = new Set(["session", "turn", "message", "command", "stdout", "stderr", "file_change", "tool", "plan", "warning", "error", "usage", "lifecycle", "result"]);
const LIMITS = { agents: 500, attempts: 1000, events: 2000, bytes: 2 * 1024 * 1024, eventChars: 16_384, diskBytes: 4 * 1024 * 1024 };
export function askActivityId(key) {
    return `ask-${shortHash(key, 24)}`;
}
/** Compact lifecycle metadata and a bounded private public-output journal, separate from replay. */
export class ActivityStore {
    dir;
    readOnly;
    agents = new Map();
    // A queued request can outlive its card in a large fan-out.
    ownedAsks = new Map();
    attempts = [];
    attemptsDiscarded = 0;
    executionId = newId("exec");
    started = Date.now();
    records = [];
    sizes = [];
    bytes = 0;
    diskBytes = 0;
    cursor = 0;
    lastSaved = 0;
    agentsDiscarded = 0;
    storageError;
    constructor(dir, readOnly = false) {
        this.dir = dir;
        this.readOnly = readOnly;
        this.load();
    }
    beginExecution(executionId = newId("exec"), startedAt) {
        this.executionId = executionId;
        if (startedAt)
            this.started = Date.parse(startedAt);
        this.ownedAsks.clear();
    }
    elapsed() {
        const ms = Date.now() - this.started;
        return ms >= 0 ? ms : undefined;
    }
    queue(input) {
        const previous = this.agents.get(input.id);
        const item = { ...input, state: "queued", attempt: previous?.attempt ?? 0, tokens: previous?.tokens, cachedTokens: previous?.cachedTokens, queuedAt: new Date().toISOString(), history: "live" };
        this.ownedAsks.set(input.id, { item, queuedMs: this.elapsed() });
        this.agents.set(input.id, item);
        if (this.agents.size > LIMITS.agents) {
            const oldest = this.agents.keys().next().value;
            this.agents.delete(oldest);
            this.agentsDiscarded++;
        }
        this.transition(input.id, "queued", "queued");
    }
    transition(id, state, text, extra = {}) {
        const active = this.ownedAsks.get(id);
        if (!active)
            return;
        const { item, current } = active;
        const now = new Date().toISOString();
        Object.assign(item, extra, { state });
        if (current) {
            current.state = state;
            if (state === "running")
                current.startMs ??= this.elapsed();
        }
        if (state === "retrying") {
            active.current = undefined;
            active.queuedMs = this.elapsed();
        }
        if (state === "running")
            item.startedAt ??= now;
        if (!ACTIVE.has(state)) {
            item.endedAt = now;
            item.pid = undefined;
            this.ownedAsks.delete(id);
        }
        this.writeOutput(item, { kind: "lifecycle", text });
        this.flush();
    }
    beginAttempt(id, cliVersion) {
        const active = this.ownedAsks.get(id);
        if (!active)
            return 0;
        const { item, queuedMs } = active;
        item.attempt++;
        active.current = {
            askId: id, executionId: this.executionId, attempt: item.attempt, state: "starting",
            phase: item.phase, visitId: item.visitId, model: item.model, queuedMs,
        };
        this.attempts.push(active.current);
        if (this.attempts.length > LIMITS.attempts) {
            this.attempts.shift();
            this.attemptsDiscarded++;
        }
        this.transition(id, "starting", `starting attempt ${item.attempt}`, { pid: undefined, cliVersion });
        return item.attempt;
    }
    observe(id, attempt, event) {
        const active = this.ownedAsks.get(id);
        if (!active?.current || active.current.attempt !== attempt)
            return;
        const { item, current } = active;
        item.lastEventAt = new Date().toISOString();
        item.lastEvent = event.event ?? event.kind;
        if (event.sessionId)
            item.sessionId = event.sessionId;
        if (event.tokens !== undefined || event.cachedTokens !== undefined) {
            const { tokens = 0, cachedTokens = 0 } = current;
            mergeUsage(current, event);
            if (current.tokens !== undefined)
                item.tokens = (item.tokens ?? 0) + current.tokens - tokens;
            if (current.cachedTokens !== undefined)
                item.cachedTokens = (item.cachedTokens ?? 0) + current.cachedTokens - cachedTokens;
        }
        this.writeOutput(item, event);
        if (Date.now() - this.lastSaved > 250)
            this.flush();
    }
    processExited(id, attempt) {
        const active = this.ownedAsks.get(id);
        // A timeout may start the retry before the previous process closes.
        const row = active?.current?.attempt === attempt ? active.current : this.attempts.findLast(item => item.executionId === this.executionId && item.askId === id && item.attempt === attempt);
        if (!row)
            return;
        if (active?.current === row)
            active.item.pid = undefined;
        if (row.startMs !== undefined)
            row.endMs ??= this.elapsed();
        this.flush();
    }
    complete(id, value) {
        const item = this.ownedAsks.get(id)?.item;
        if (!item)
            return;
        this.writeOutput(item, { kind: "result", text: display(value) });
        this.transition(id, "completed", "completed");
    }
    finishPending(state, reason) {
        for (const id of this.ownedAsks.keys())
            this.transition(id, state, reason, { pid: undefined });
    }
    /** Seed legacy answers without writes; reconcile interrupted modern completions on replay. */
    savedResult(input, value) {
        const existing = this.agents.get(input.id);
        if (existing) {
            if (this.ownedAsks.has(input.id))
                return;
            const relink = existing.visitId !== input.visitId;
            if (relink)
                Object.assign(existing, { visitId: input.visitId, phase: input.phase, history: "replayed" });
            if (existing.state !== "completed" || existing.pid !== undefined) {
                Object.assign(existing, { state: "completed", pid: undefined, endedAt: undefined, history: "replayed" });
                this.writeOutput(existing, { kind: "result", text: display(value), historical: true, event: "replay" });
            }
            else if (!relink)
                return;
            this.flush();
            return;
        }
        const item = { ...input, state: "completed", attempt: 0, history: "saved_result" };
        this.agents.set(item.id, item);
        if (this.agents.size > LIMITS.agents) {
            const oldest = this.agents.keys().next().value;
            this.agents.delete(oldest);
            this.agentsDiscarded++;
        }
        this.retain({ id: ++this.cursor, askId: item.id, visitId: item.visitId, agent: item.agent, seq: item.seq, attempt: 0, kind: "result", text: truncate(display(value), LIMITS.eventChars), historical: true });
    }
    snapshot(owned) {
        return {
            owned,
            attempts: this.attempts.map(row => (row.state === "running" || row.state === "starting") &&
                (!owned || this.ownedAsks.get(row.askId)?.current !== row) ? { ...row, state: "unknown" } : { ...row }),
            attemptsDiscarded: this.attemptsDiscarded,
            agents: [...this.agents.values()].map((item) => (!owned || !this.ownedAsks.has(item.id)) && ACTIVE.has(item.state)
                ? { ...item, state: "unknown", lastKnownState: item.state }
                : { ...item }),
            outputCursor: this.cursor,
            retainedFrom: this.records[0]?.id ?? this.cursor + 1,
            truncated: this.agentsDiscarded > 0 || this.attemptsDiscarded > 0 || (this.records[0]?.id ?? this.cursor + 1) > 1,
            agentsDiscarded: this.agentsDiscarded,
            storageError: this.storageError,
            limits: { ...LIMITS },
        };
    }
    output(options = {}) {
        const after = options.after ?? 0;
        const limit = Math.min(500, Math.max(1, options.limit ?? 200));
        const matches = this.records.filter((event) => event.id > after && (!options.askId || event.askId === options.askId));
        const events = matches.slice(0, limit);
        const hasMore = matches.length > events.length;
        const retainedFrom = this.records[0]?.id ?? this.cursor + 1;
        return {
            events: events.map((event) => ({ ...event })),
            nextCursor: hasMore ? events.at(-1).id : this.cursor,
            retainedFrom,
            lastCursor: this.cursor,
            hasMore,
            truncated: after < retainedFrom - 1,
        };
    }
    writeOutput(item, event) {
        const record = {
            id: ++this.cursor, askId: item.id, visitId: item.visitId, agent: item.agent, seq: item.seq, attempt: item.attempt,
            time: event.historical ? undefined : new Date().toISOString(), kind: event.kind, text: truncate(event.text, LIMITS.eventChars),
            itemId: event.itemId, event: event.event, exitCode: event.exitCode, historical: event.historical,
        };
        this.retain(record);
        if (this.readOnly)
            return;
        try {
            const line = JSON.stringify(record) + "\n";
            const size = Buffer.byteLength(line);
            if (this.diskBytes + size > LIMITS.diskBytes) {
                const body = this.records.map((entry) => JSON.stringify(entry) + "\n").join("");
                fs.writeFileSync(path.join(this.dir, "agent-output.jsonl"), body, { mode: 0o600 });
                this.diskBytes = Buffer.byteLength(body);
            }
            else {
                fs.appendFileSync(path.join(this.dir, "agent-output.jsonl"), line, { mode: 0o600 });
                this.diskBytes += size;
            }
        }
        catch (error) {
            this.persistenceError(error);
        }
    }
    retain(record) {
        const size = Buffer.byteLength(JSON.stringify(record)) + 1;
        this.records.push(record);
        this.sizes.push(size);
        this.bytes += size;
        while (this.records.length > LIMITS.events || this.bytes > LIMITS.bytes) {
            this.records.shift();
            this.bytes -= this.sizes.shift();
        }
        this.cursor = Math.max(this.cursor, record.id);
    }
    flush() {
        if (this.readOnly)
            return;
        try {
            const serialize = () => JSON.stringify({
                version: 1, cursor: this.cursor, agents: [...this.agents.values()], agentsDiscarded: this.agentsDiscarded,
                attempts: this.attempts, attemptsDiscarded: this.attemptsDiscarded,
            });
            let body = serialize();
            let excess = Buffer.byteLength(body) - LIMITS.bytes;
            if (excess > 0) {
                while (excess > 0) {
                    let oldest;
                    if (this.attempts.length > this.agents.size) {
                        oldest = this.attempts.shift();
                        this.attemptsDiscarded++;
                    }
                    else {
                        oldest = this.agents.values().next().value;
                        this.agents.delete(oldest.id);
                        this.agentsDiscarded++;
                    }
                    // Reserve one byte for a possible extra digit in the discard count.
                    excess -= Buffer.byteLength(JSON.stringify(oldest)) - 1;
                }
                body = serialize();
            }
            fs.writeFileSync(path.join(this.dir, "activity.json"), body, { mode: 0o600 });
            this.lastSaved = Date.now();
        }
        catch (error) {
            this.persistenceError(error);
        }
    }
    load() {
        const metadata = path.join(this.dir, "activity.json");
        if (fs.existsSync(metadata)) {
            try {
                if (fs.statSync(metadata).size > LIMITS.bytes)
                    throw new Error("activity metadata exceeds its limit");
                const data = JSON.parse(fs.readFileSync(metadata, "utf8"));
                if (data.version !== 1 || !Array.isArray(data.agents))
                    throw new Error("unrecognized activity metadata");
                this.cursor = Number.isSafeInteger(data.cursor) && data.cursor >= 0 ? data.cursor : 0;
                this.agentsDiscarded = data.agentsDiscarded ?? 0;
                for (const item of data.agents.slice(-LIMITS.agents)) {
                    if (typeof item.id === "string" && typeof item.agent === "string" && typeof item.state === "string")
                        this.agents.set(item.id, item);
                }
                if (Array.isArray(data.attempts)) {
                    this.attemptsDiscarded = (data.attemptsDiscarded ?? 0) + Math.max(0, data.attempts.length - LIMITS.attempts);
                    this.attempts = data.attempts.slice(-LIMITS.attempts).filter(row => typeof row?.askId === "string" && typeof row.executionId === "string" && Number.isSafeInteger(row.attempt) && row.attempt > 0 &&
                        (ACTIVE.has(row.state) || ["completed", "stopped", "errored"].includes(row.state)));
                }
            }
            catch (error) {
                this.persistenceError(error);
            }
        }
        const file = path.join(this.dir, "agent-output.jsonl");
        if (!fs.existsSync(file))
            return;
        try {
            const fd = fs.openSync(file, "r");
            let raw;
            try {
                this.diskBytes = fs.fstatSync(fd).size;
                const length = Math.min(this.diskBytes, LIMITS.diskBytes);
                const buffer = Buffer.alloc(length);
                fs.readSync(fd, buffer, 0, length, this.diskBytes - length);
                raw = buffer.toString("utf8");
                if (this.diskBytes > length)
                    raw = raw.slice(raw.indexOf("\n") + 1);
            }
            finally {
                fs.closeSync(fd);
            }
            for (const line of raw.split("\n")) {
                try {
                    const event = JSON.parse(line);
                    if (Number.isSafeInteger(event.id) && event.id > 0 && typeof event.askId === "string" && typeof event.text === "string" && KINDS.has(event.kind))
                        this.retain({ ...event, text: truncate(event.text, LIMITS.eventChars) });
                }
                catch { /* tolerate a torn tail */ }
            }
        }
        catch (error) {
            this.persistenceError(error);
        }
    }
    persistenceError(error) {
        this.storageError = truncate(error instanceof Error ? error.message : String(error), 400);
    }
}
function display(value) {
    if (typeof value === "string")
        return value;
    try {
        return JSON.stringify(value, null, 2) ?? String(value);
    }
    catch {
        return String(value);
    }
}
