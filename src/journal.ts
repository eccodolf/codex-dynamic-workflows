import type { CodexRuntime } from "./launcher.js";
import type { ChartSpec, ChartOptions } from "./dashboards.js";
import type { WriterPatch } from "./worktrees.js";
import type { Integration } from "./integration.js";
import * as fs from "node:fs";
import * as path from "node:path";

export interface WriteAttempt {
  askId: string;
  attempt: number;
  executionId: string;
  visitId?: string;
}

export type LoopPass = { loop: number; iteration: number };
export type ExitReason = "continue" | "break" | "condition" | "return" | "error";

/**
 * Append-only run journal. Everything a replay needs settles here:
 * ask results (including escalated ones and their answers), world reads,
 * runs, logs, reports, artifacts, holes and questions.
 */
export type JournalEntry =
  | ({ k: "ask_started"; key: string } & WriteAttempt)
  | ({ k: "ask_finished"; key: string; needsCorrection?: true } & WriteAttempt)
  | ({ k: "ask"; key: string; phase?: string; agent: string; seq: number; prompt: string; typeName?: string; model?: string; result: unknown; sessionId?: string; patch?: WriterPatch; reviewDigest?: string; tokens?: number; cachedTokens?: number; escalated?: { question: string; evidence?: string; answer: string } } & Partial<WriteAttempt>)
  | ({ k: "integration" } & Integration)
  | { k: "apply_started"; digest: string }
  | { k: "apply_finished"; digest: string; outcome: "applied" | "unknown" }
  | { k: "usage"; askId: string; attempt: number; executionId?: string; visitId?: string; phase?: string; model?: string; tokens?: number; cachedTokens?: number }
  | { k: "run_started"; key: string; inputHash: string; visitId?: string; cmd: string; args: string[] }
  | { k: "run"; key: string; inputHash?: string; phase?: string; visitId?: string; cmd: string; args: string[]; result: { exitCode: number; stdout: string; stderr: string } }
  | { k: "glob"; key: string; pattern: string; result: string[] }
  | { k: "read"; key: string; file: string; result: string }
  | { k: "grep"; key: string; pattern: string; glob: string; result: string[] }
  | { k: "git"; key: string; base?: string; result: string[] }
  | { k: "inspection"; key: string; result: unknown }
  | { k: "log"; line: string }
  | { k: "report"; id?: string; visitId?: string; item: unknown; tag?: string }
  | { k: "chart"; id: string; spec: ChartSpec; options?: ChartOptions }
  | { k: "phase"; name: string; seq: number; loop?: number; iteration?: number; visitId?: string; parentVisitId?: string; previousVisitId?: string; loopPath?: LoopPass[]; branchId?: string }
  | { k: "trace"; visitId: string; branchId?: string; exitReason?: ExitReason }
  | { k: "artifact"; id: string; kind: "file" | "markdown" | "chart"; path?: string; title?: string; description?: string; primary?: boolean; version: number }
  | { k: "hole_open"; id: string; name: string; prompt: string }
  | { k: "hole_fill_started"; id: string; name: string; beforeDigest: string; afterDigest: string }
  | { k: "hole_filled"; id: string; name: string }
  | ({ k: "question"; id: string; agent: string; question: string; evidence?: string; key?: string } & Partial<WriteAttempt>)
  | { k: "question_answer"; id: string; answer: string }
  | { k: "runtime"; runtime: CodexRuntime }
  | { k: "outcome"; result?: unknown; error?: unknown }
  | { k: "warning"; message: string }
  | { k: "status"; status: string; detail?: string };

const CACHE_KINDS = new Set(["ask", "run_started", "run", "glob", "read", "grep", "git", "inspection"]);
const IMPORTED_CACHE_FILE = "imported-cache.jsonl";

export class Journal {
  private entries: JournalEntry[] = [];
  private cacheMap = new Map<string, Extract<JournalEntry, { key: string }>>();
  private cacheRanks = new Map<string, number>();
  private readonly writes = new Map<string, WriteAttempt & { state: "open" | "question" | "finished" | "interrupted"; needsCorrection?: true }>();
  private fd: number | undefined;
  private closed = false;
  private diskBytes = 0;
  private needsSeparator = false;
  private readonly filePath: string;

  constructor(runDir: string, readonly readOnly = false, openForAppend = true) {
    this.filePath = path.join(runDir, "journal.jsonl");
    if (fs.existsSync(this.filePath)) {
      const raw = fs.readFileSync(this.filePath);
      this.diskBytes = raw.length;
      this.needsSeparator = raw.length > 0 && raw[raw.length - 1] !== 0x0a;
      for (const line of raw.toString("utf8").split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          this.appendRaw(JSON.parse(trimmed) as JournalEntry);
        } catch {
          // Skip damaged records while keeping the rest of the journal.
        }
      }
    }
    if (!readOnly && openForAppend) this.fd = fs.openSync(this.filePath, "a");
  }

  /** Finished work available to an amendment, including work inherited by its predecessor. */
  static loadCache(runDir: string, journal = new Journal(runDir, true)): Map<string, CacheEntry> {
    const map = this.loadImportedCache(runDir);
    for (const [key, entry] of journal.cacheMap) {
      map.delete(key);
      map.set(key, entry);
    }
    return map;
  }

  static loadImportedCache(runDir: string): Map<string, CacheEntry> {
    const file = path.join(runDir, IMPORTED_CACHE_FILE);
    const map = new Map<string, CacheEntry>();
    if (!fs.existsSync(file)) return map;
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed) as JournalEntry;
        if (CACHE_KINDS.has(entry.k) && "key" in entry && entry.key !== undefined) {
          map.delete(entry.key);
          map.set(entry.key, entry as CacheEntry);
        }
      } catch {
        // torn tail: ignore
      }
    }
    return map;
  }

  static saveImportedCache(runDir: string, cache: ReadonlyMap<string, CacheEntry>): void {
    if (!cache.size) return;
    // Keep inherited entries out of the journal used for this run's token accounting.
    const records = Array.from(cache.values(), (entry) => JSON.stringify(entry));
    fs.writeFileSync(path.join(runDir, IMPORTED_CACHE_FILE), records.join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
  }

  append(entry: JournalEntry): void {
    if (this.readOnly) throw new Error("legacy journal is read-only");
    if (this.closed) throw new Error("The run journal is closed");
    this.fd ??= fs.openSync(this.filePath, "a");
    const line = Buffer.from((this.needsSeparator ? "\n" : "") + JSON.stringify(entry) + "\n");
    let offset = 0;
    try {
      while (offset < line.length) {
        const written = fs.writeSync(this.fd, line, offset, line.length - offset);
        if (written === 0) throw new Error("The run journal stopped accepting bytes.");
        offset += written;
        this.diskBytes += written;
      }
      if (entry.k === "ask_started" || entry.k === "run_started" || entry.k === "hole_fill_started" ||
          entry.k === "apply_started" || entry.k === "apply_finished") fs.fsyncSync(this.fd);
      this.needsSeparator = false;
      this.appendRaw(entry);
    } catch (error) {
      if (offset > 0) this.needsSeparator = line[offset - 1] !== 10;
      throw error;
    }
  }

  isCurrent(): boolean {
    return this.diskBytes === (fs.statSync(this.filePath, { throwIfNoEntry: false })?.size ?? 0);
  }

  get(key: string): Extract<JournalEntry, { key: string }> | undefined {
    return this.cacheMap.get(key);
  }

  order(key: string): number | undefined {
    return this.cacheRanks.get(key);
  }

  all(): readonly JournalEntry[] {
    return this.entries;
  }

  get unfinishedWrite(): WriteAttempt | undefined {
    for (const write of this.writes.values()) {
      if (write.state === "open" || write.state === "interrupted") return write;
    }
  }

  close(): void {
    this.closed = true;
    if (this.fd !== undefined) {
      fs.closeSync(this.fd);
      this.fd = undefined;
    }
  }

  private appendRaw(entry: JournalEntry): void {
    if (entry.k === "ask_started") {
      const previous = this.writes.get(entry.key);
      if (previous?.executionId === entry.executionId && previous.attempt >= entry.attempt) return;
      this.writes.set(entry.key, { ...entry, state: "open", needsCorrection: previous?.needsCorrection });
    } else if (entry.k === "ask" || entry.k === "question" || entry.k === "ask_finished") {
      const write = entry.key && this.writes.get(entry.key);
      // Old journals and read-only turns have no markers. A text clarification
      // settles from the owner's answer without launching another attempt.
      if (write || entry.executionId !== undefined) {
        if (!write) return;
        if (write.state === "question" && entry.k === "ask" && entry.escalated && !entry.executionId) {
          write.state = "finished";
        } else {
          if (write.state !== "open" || write.executionId !== entry.executionId ||
              write.askId !== entry.askId || write.attempt !== entry.attempt) return;
          // A malformed reply may follow edits, even if the corrective turn fails to launch.
          if (entry.k === "ask_finished") {
            write.needsCorrection ||= entry.needsCorrection;
            write.state = write.needsCorrection ? "interrupted" : "finished";
          } else write.state = entry.k === "question" ? "question" : "finished";
        }
      }
    } else if (entry.k === "outcome") {
      for (const write of this.writes.values()) if (write.state === "open") write.state = "interrupted";
    }
    this.entries.push(entry);
    if (CACHE_KINDS.has(entry.k) && "key" in entry && entry.key !== undefined) {
      this.cacheMap.delete(entry.key);
      this.cacheMap.set(entry.key, entry as CacheEntry);
      this.cacheRanks.set(entry.key, this.entries.length - 1);
    }
  }
}

export type CacheEntry = Extract<JournalEntry, { key: string }>;
