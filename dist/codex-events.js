import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
// Bounds apply to retained framing, public text, and deduplication independently.
const MAX_LINE_CHARS = 256 * 1024;
const MAX_TEXT_BYTES = 16 * 1024;
const MAX_ITEMS = 256;
const MAX_WARNINGS = 128;
const MAX_ID_CHARS = 512;
const TRUNCATED = "\n[truncated]";
function record(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}
function count(value) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function id(value) {
    return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_CHARS ? value : undefined;
}
function boundedText(text) {
    if (Buffer.byteLength(text, "utf8") <= MAX_TEXT_BYTES)
        return text;
    const bytes = Buffer.from(text, "utf8");
    let end = MAX_TEXT_BYTES - Buffer.byteLength(TRUNCATED);
    while ((bytes[end] & 0xc0) === 0x80)
        end--;
    return bytes.toString("utf8", 0, end) + TRUNCATED;
}
function digest(text) {
    return createHash("sha256").update(text, "utf8").digest("hex");
}
function status(item, event) {
    if (item.status === "in_progress" || item.status === "completed" || item.status === "failed")
        return item.status;
    return event === "item.completed" ? "completed" : "in_progress";
}
/** Normalizes only the public subset of `codex exec --json` available-event output. */
export class CodexEventStream {
    emit;
    sessionId;
    tokens;
    cachedTokens;
    warnings = [];
    failure;
    decoder = new StringDecoder("utf8");
    pending = "";
    discarding = false;
    ended = false;
    // Lengths and hashes avoid retaining even large public cumulative payloads.
    items = new Map();
    constructor(emit) {
        this.emit = emit;
    }
    write(chunk) {
        if (this.ended)
            return;
        this.consume(this.decoder.write(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk));
    }
    end() {
        if (this.ended)
            return;
        this.ended = true;
        this.consume(this.decoder.end());
        const finalLine = this.pending;
        this.pending = "";
        if (!this.discarding && finalLine)
            this.parseLine(finalLine);
        this.items.clear();
    }
    consume(text) {
        let start = 0;
        while (start < text.length) {
            const newline = text.indexOf("\n", start);
            const end = newline < 0 ? text.length : newline;
            if (!this.discarding) {
                if (this.pending.length + end - start > MAX_LINE_CHARS) {
                    this.pending = "";
                    this.discarding = true;
                    this.warn("Skipped oversized Codex event line.");
                }
                else {
                    this.pending += text.slice(start, end);
                }
            }
            if (newline < 0)
                return;
            const line = this.pending;
            this.pending = "";
            if (!this.discarding)
                this.parseLine(line);
            this.discarding = false;
            start = newline + 1;
        }
    }
    parseLine(line) {
        if (!line.trim())
            return;
        let event;
        try {
            event = record(JSON.parse(line));
        }
        catch {
            this.warn("Skipped malformed Codex event line.");
            return;
        }
        if (!event || typeof event.type !== "string")
            return;
        const type = event.type;
        switch (type) {
            case "thread.started": {
                const sessionId = id(event.thread_id);
                if (!sessionId || sessionId === this.sessionId)
                    return;
                this.sessionId = sessionId;
                this.publish({ kind: "session", text: "Session started", event: type, sessionId });
                break;
            }
            case "turn.started":
                this.items.clear();
                this.publish({ kind: "turn", text: "Turn started", event: type });
                break;
            case "turn.completed":
                this.publish({ kind: "turn", text: "Turn completed", event: type });
                this.usage(record(event.usage), type);
                break;
            case "turn.failed":
            case "error": {
                const message = type === "turn.failed" ? record(event.error)?.message : event.message;
                const text = boundedText(typeof message === "string" && message ? message : "Codex turn failed.");
                if (type === "turn.failed")
                    this.failure = text;
                else
                    this.failure ??= text;
                this.publish({ kind: "error", text, event: type });
                break;
            }
            case "item.started":
            case "item.updated":
            case "item.completed": {
                const item = record(event.item);
                if (item)
                    this.item(item, type);
                break;
            }
            // Unknown events and all reasoning/hidden payloads are deliberately ignored.
        }
    }
    item(item, event) {
        const itemId = id(item.id);
        const identity = { event, ...(itemId ? { itemId } : {}) };
        switch (item.type) {
            case "agent_message":
                if (typeof item.text === "string")
                    this.itemText("message", item.text, identity, true);
                break;
            case "command_execution": {
                const exitCode = typeof item.exit_code === "number" && Number.isSafeInteger(item.exit_code) ? item.exit_code : undefined;
                if (typeof item.command === "string") {
                    const summary = `${item.command} (${status(item, event)}${exitCode === undefined ? "" : `, exit ${exitCode}`})`;
                    this.itemText("command", summary, identity, false, exitCode);
                }
                if (typeof item.aggregated_output === "string")
                    this.itemText("stdout", item.aggregated_output, identity, true, exitCode);
                break;
            }
            case "file_change": {
                if (!Array.isArray(item.changes))
                    return;
                const changes = [];
                for (const value of item.changes) {
                    const change = record(value);
                    if (change && typeof change.path === "string" && (change.kind === "add" || change.kind === "update" || change.kind === "delete")) {
                        changes.push(`${change.kind} ${change.path} (${status(item, event)})`);
                    }
                }
                this.itemText("file_change", changes.join("\n"), identity);
                break;
            }
            case "mcp_tool_call": {
                if (typeof item.tool !== "string")
                    return;
                const name = `${typeof item.server === "string" ? `${item.server}.` : ""}${item.tool}`;
                const message = record(item.error)?.message;
                this.itemText("tool", `${name} (${status(item, event)})${typeof message === "string" ? `: ${message}` : ""}`, identity);
                break;
            }
            case "web_search":
                if (typeof item.query === "string")
                    this.itemText("tool", `Web search: ${item.query} (${status(item, event)})`, identity);
                break;
            case "todo_list": {
                if (!Array.isArray(item.items))
                    return;
                const todos = [];
                for (const value of item.items) {
                    const todo = record(value);
                    if (todo && typeof todo.text === "string")
                        todos.push(`[${todo.completed === true ? "x" : " "}] ${todo.text}`);
                }
                this.itemText("plan", todos.join("\n"), identity);
                break;
            }
            case "error":
                if (typeof item.message === "string" && item.message)
                    this.warn(item.message, identity);
                break;
        }
    }
    itemText(kind, text, identity, cumulative = false, exitCode) {
        let delta = text;
        if (identity.itemId) {
            const state = this.items.get(identity.itemId) ?? {};
            this.items.delete(identity.itemId);
            this.items.set(identity.itemId, state);
            if (this.items.size > MAX_ITEMS)
                this.items.delete(this.items.keys().next().value);
            const previous = state[kind];
            const next = { length: text.length, digest: digest(text) };
            state[kind] = next;
            if (previous?.length === next.length && previous.digest === next.digest)
                return;
            if (cumulative && previous && text.length >= previous.length && digest(text.slice(0, previous.length)) === previous.digest) {
                delta = text.slice(previous.length);
            }
        }
        if (delta)
            this.publish({ kind, text: delta, ...identity, ...(exitCode === undefined ? {} : { exitCode }) });
    }
    usage(usage, event) {
        if (!usage)
            return;
        const beforeTokens = this.tokens;
        const beforeCached = this.cachedTokens;
        const input = count(usage.input_tokens);
        const output = count(usage.output_tokens);
        const total = (input ?? 0) + (output ?? 0);
        if ((input !== undefined || output !== undefined) && Number.isSafeInteger(total))
            this.tokens = Math.max(this.tokens ?? 0, total);
        const cached = count(usage.cached_input_tokens);
        if (cached !== undefined)
            this.cachedTokens = Math.max(this.cachedTokens ?? 0, cached);
        if (this.tokens === beforeTokens && this.cachedTokens === beforeCached)
            return;
        this.publish({
            kind: "usage", text: `Tokens: ${this.tokens ?? "unknown"}${this.cachedTokens === undefined ? "" : ` (cached: ${this.cachedTokens})`}`,
            event, tokens: this.tokens, cachedTokens: this.cachedTokens,
        });
    }
    warn(message, identity = {}) {
        const text = boundedText(message);
        if (this.warnings.includes(text) || this.warnings.length >= MAX_WARNINGS)
            return;
        this.warnings.push(text);
        this.publish({ kind: "warning", text, ...identity });
    }
    publish(event) {
        try {
            const result = this.emit({ ...event, text: boundedText(event.text) });
            if (result && typeof result.then === "function") {
                void Promise.resolve(result).catch(() => { });
            }
        }
        catch {
            // Neither synchronous nor asynchronous observer failures may fail an ask.
        }
    }
}
