import * as fs from "node:fs";
import * as path from "node:path";
import type { PublicCodexEvent, PublicEventKind } from "./codex-events.js";
import { shortHash, truncate } from "./util.js";

export type AgentState = "queued" | "starting" | "running" | "waiting_question" | "retrying" | "completed" | "errored" | "stopped" | "unknown";
export interface AgentActivity {
  id: string;
  agent: string;
  seq: number;
  phase?: string;
  visitId?: string;
  model?: string;
  state: AgentState;
  attempt: number;
  queuedAt?: string;
  startedAt?: string;
  endedAt?: string;
  lastEventAt?: string;
  lastEvent?: string;
  pid?: number;
  cliVersion?: string;
  sessionId?: string;
  tokens?: number;
  cachedTokens?: number;
  error?: string;
  history: "live" | "saved_result" | "replayed";
}
export interface OutputRecord {
  id: number;
  askId: string;
  visitId?: string;
  agent: string;
  seq: number;
  attempt: number;
  time?: string;
  kind: PublicEventKind | "lifecycle" | "result";
  text: string;
  itemId?: string;
  event?: string;
  exitCode?: number;
  historical?: boolean;
}

const ACTIVE = new Set<AgentState>(["queued", "starting", "running", "waiting_question", "retrying", "unknown"]);
const KINDS = new Set(["session", "turn", "message", "command", "stdout", "stderr", "file_change", "tool", "plan", "warning", "error", "usage", "lifecycle", "result"]);
const LIMITS = { agents: 500, events: 2000, bytes: 2 * 1024 * 1024, eventChars: 16_384, diskBytes: 4 * 1024 * 1024 };

export function askActivityId(key: string): string {
  return `ask-${shortHash(key, 24)}`;
}

/** Compact lifecycle metadata and a bounded private public-output journal, separate from replay. */
export class ActivityStore {
  private agents = new Map<string, AgentActivity>();
  private ownedAsks = new Set<string>();
  private records: OutputRecord[] = [];
  private sizes: number[] = [];
  private bytes = 0;
  private diskBytes = 0;
  private cursor = 0;
  private lastSaved = 0;
  private usage = new Map<string, { tokens: number; cached: number }>();
  private agentsDiscarded = 0;
  storageError: string | undefined;

  constructor(private readonly dir: string, private readonly readOnly = false) {
    this.load();
  }

  beginExecution(): void {
    this.ownedAsks.clear();
  }

  queue(input: Pick<AgentActivity, "id" | "agent" | "seq" | "phase" | "visitId" | "model">): void {
    const previous = this.agents.get(input.id);
    this.ownedAsks.add(input.id);
    this.agents.set(input.id, { ...input, state: "queued", attempt: previous?.attempt ?? 0, tokens: previous?.tokens, cachedTokens: previous?.cachedTokens, queuedAt: new Date().toISOString(), history: "live" });
    if (this.agents.size > LIMITS.agents) {
      const oldest = this.agents.keys().next().value!;
      this.agents.delete(oldest);
      this.ownedAsks.delete(oldest);
      this.agentsDiscarded++;
    }
    this.transition(input.id, "queued", "queued");
  }

  transition(id: string, state: AgentState, text: string, extra: Partial<Pick<AgentActivity, "pid" | "cliVersion" | "error">> = {}): void {
    const item = this.agents.get(id);
    if (!item) return;
    const now = new Date().toISOString();
    Object.assign(item, extra, { state });
    if (state === "running") item.startedAt ??= now;
    if (!ACTIVE.has(state)) { item.endedAt = now; item.pid = undefined; }
    this.writeOutput(item, { kind: "lifecycle", text });
    this.flush();
  }

  beginAttempt(id: string, cliVersion: string): number {
    const item = this.agents.get(id);
    if (!item) return 0;
    item.attempt++;
    this.transition(id, "starting", `starting attempt ${item.attempt}`, { pid: undefined, cliVersion });
    return item.attempt;
  }

  observe(id: string, attempt: number, event: PublicCodexEvent): void {
    const item = this.agents.get(id);
    if (!item || !this.ownedAsks.has(id) || item.attempt !== attempt || !ACTIVE.has(item.state)) return;
    item.lastEventAt = new Date().toISOString();
    item.lastEvent = event.event ?? event.kind;
    if (event.sessionId) item.sessionId = event.sessionId;
    if (event.tokens !== undefined || event.cachedTokens !== undefined) {
      const key = `${id}:${attempt}`;
      const previous = this.usage.get(key) ?? { tokens: 0, cached: 0 };
      if (event.tokens !== undefined) item.tokens = (item.tokens ?? 0) + Math.max(0, event.tokens - previous.tokens);
      if (event.cachedTokens !== undefined) item.cachedTokens = (item.cachedTokens ?? 0) + Math.max(0, event.cachedTokens - previous.cached);
      this.usage.set(key, { tokens: Math.max(previous.tokens, event.tokens ?? 0), cached: Math.max(previous.cached, event.cachedTokens ?? 0) });
      if (this.usage.size > LIMITS.agents) this.usage.delete(this.usage.keys().next().value!);
    }
    this.writeOutput(item, event);
    if (Date.now() - this.lastSaved > 250) this.flush();
  }

  processExited(id: string, attempt: number): void {
    const item = this.agents.get(id);
    if (this.ownedAsks.has(id) && item?.attempt === attempt) { item.pid = undefined; this.flush(); }
  }

  complete(id: string, value: unknown): void {
    const item = this.agents.get(id);
    if (!item) return;
    this.writeOutput(item, { kind: "result", text: display(value) });
    this.transition(id, "completed", "completed");
  }

  finishPending(state: "stopped" | "errored", reason: string): void {
    for (const item of this.agents.values()) if (this.ownedAsks.has(item.id) && ACTIVE.has(item.state)) this.transition(item.id, state, reason, { pid: undefined });
  }

  /** Seed legacy answers without writes; reconcile interrupted modern completions on replay. */
  savedResult(input: Pick<AgentActivity, "id" | "agent" | "seq" | "phase" | "visitId" | "model" | "tokens" | "cachedTokens">, value: unknown): void {
    const existing = this.agents.get(input.id);
    if (existing) {
      if (this.ownedAsks.has(input.id)) return;
      const relink = existing.visitId !== input.visitId;
      if (relink) Object.assign(existing, { visitId: input.visitId, phase: input.phase, history: "replayed" });
      if (existing.state !== "completed" || existing.pid !== undefined) {
        Object.assign(existing, { state: "completed", pid: undefined, endedAt: undefined, history: "replayed" });
        this.writeOutput(existing, { kind: "result", text: display(value), historical: true, event: "replay" });
      } else if (!relink) return;
      this.flush();
      return;
    }
    const item: AgentActivity = { ...input, state: "completed", attempt: 0, history: "saved_result" };
    this.agents.set(item.id, item);
    if (this.agents.size > LIMITS.agents) {
      const oldest = this.agents.keys().next().value!;
      this.agents.delete(oldest); this.ownedAsks.delete(oldest); this.agentsDiscarded++;
    }
    this.retain({ id: ++this.cursor, askId: item.id, visitId: item.visitId, agent: item.agent, seq: item.seq, attempt: 0, kind: "result", text: truncate(display(value), LIMITS.eventChars), historical: true });
  }

  snapshot(owned: boolean) {
    return {
      owned,
      agents: [...this.agents.values()].map((item) => (!owned || !this.ownedAsks.has(item.id)) && ACTIVE.has(item.state)
        ? { ...item, state: "unknown" as const, lastKnownState: item.state }
        : { ...item }),
      outputCursor: this.cursor,
      retainedFrom: this.records[0]?.id ?? this.cursor + 1,
      truncated: this.agentsDiscarded > 0 || (this.records[0]?.id ?? this.cursor + 1) > 1,
      agentsDiscarded: this.agentsDiscarded,
      storageError: this.storageError,
      limits: { ...LIMITS },
    };
  }

  output(options: { after?: number; askId?: string; limit?: number } = {}) {
    const after = options.after ?? 0;
    const limit = Math.min(500, Math.max(1, options.limit ?? 200));
    const matches = this.records.filter((event) => event.id > after && (!options.askId || event.askId === options.askId));
    const events = matches.slice(0, limit);
    const hasMore = matches.length > events.length;
    const retainedFrom = this.records[0]?.id ?? this.cursor + 1;
    return {
      events: events.map((event) => ({ ...event })),
      nextCursor: hasMore ? events.at(-1)!.id : this.cursor,
      retainedFrom,
      lastCursor: this.cursor,
      hasMore,
      truncated: after < retainedFrom - 1,
    };
  }

  private writeOutput(item: AgentActivity, event: Pick<OutputRecord, "kind" | "text" | "itemId" | "event" | "exitCode" | "historical">): void {
    const record: OutputRecord = {
      id: ++this.cursor, askId: item.id, visitId: item.visitId, agent: item.agent, seq: item.seq, attempt: item.attempt,
      time: event.historical ? undefined : new Date().toISOString(), kind: event.kind, text: truncate(event.text, LIMITS.eventChars),
      itemId: event.itemId, event: event.event, exitCode: event.exitCode, historical: event.historical,
    };
    this.retain(record);
    if (this.readOnly) return;
    try {
      const line = JSON.stringify(record) + "\n";
      const size = Buffer.byteLength(line);
      if (this.diskBytes + size > LIMITS.diskBytes) {
        const body = this.records.map((entry) => JSON.stringify(entry) + "\n").join("");
        fs.writeFileSync(path.join(this.dir, "agent-output.jsonl"), body, { mode: 0o600 });
        this.diskBytes = Buffer.byteLength(body);
      } else {
        fs.appendFileSync(path.join(this.dir, "agent-output.jsonl"), line, { mode: 0o600 });
        this.diskBytes += size;
      }
    } catch (error) { this.persistenceError(error); }
  }

  private retain(record: OutputRecord): void {
    const size = Buffer.byteLength(JSON.stringify(record)) + 1;
    this.records.push(record); this.sizes.push(size); this.bytes += size;
    while (this.records.length > LIMITS.events || this.bytes > LIMITS.bytes) {
      this.records.shift(); this.bytes -= this.sizes.shift()!;
    }
    this.cursor = Math.max(this.cursor, record.id);
  }

  private flush(): void {
    if (this.readOnly) return;
    try {
      fs.writeFileSync(path.join(this.dir, "activity.json"), JSON.stringify({ version: 1, cursor: this.cursor, agents: [...this.agents.values()], agentsDiscarded: this.agentsDiscarded }), { mode: 0o600 });
      this.lastSaved = Date.now();
    } catch (error) { this.persistenceError(error); }
  }

  private load(): void {
    const metadata = path.join(this.dir, "activity.json");
    if (fs.existsSync(metadata)) {
      try {
        if (fs.statSync(metadata).size > LIMITS.bytes) throw new Error("activity metadata exceeds its limit");
        const data = JSON.parse(fs.readFileSync(metadata, "utf8")) as { version?: number; cursor?: number; agents?: AgentActivity[]; agentsDiscarded?: number };
        if (data.version !== 1 || !Array.isArray(data.agents)) throw new Error("unrecognized activity metadata");
        this.cursor = Number.isSafeInteger(data.cursor) && data.cursor! >= 0 ? data.cursor! : 0;
        this.agentsDiscarded = data.agentsDiscarded ?? 0;
        for (const item of data.agents.slice(-LIMITS.agents)) {
          if (typeof item.id === "string" && typeof item.agent === "string" && typeof item.state === "string") this.agents.set(item.id, item);
        }
      } catch (error) { this.persistenceError(error); }
    }
    const file = path.join(this.dir, "agent-output.jsonl");
    if (!fs.existsSync(file)) return;
    try {
      const fd = fs.openSync(file, "r");
      let raw: string;
      try {
        this.diskBytes = fs.fstatSync(fd).size;
        const length = Math.min(this.diskBytes, LIMITS.diskBytes);
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, this.diskBytes - length);
        raw = buffer.toString("utf8");
        if (this.diskBytes > length) raw = raw.slice(raw.indexOf("\n") + 1);
      } finally { fs.closeSync(fd); }
      for (const line of raw.split("\n")) {
        try {
          const event = JSON.parse(line) as OutputRecord;
          if (Number.isSafeInteger(event.id) && event.id > 0 && typeof event.askId === "string" && typeof event.text === "string" && KINDS.has(event.kind)) this.retain({ ...event, text: truncate(event.text, LIMITS.eventChars) });
        } catch { /* tolerate a torn tail */ }
      }
    } catch (error) { this.persistenceError(error); }
  }

  private persistenceError(error: unknown): void {
    this.storageError = truncate(error instanceof Error ? error.message : String(error), 400);
  }
}

function display(value: unknown): string {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2) ?? String(value); }
  catch { return String(value); }
}
