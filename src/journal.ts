import type { CodexRuntime } from "./launcher.js";
import type { ChartSpec, ChartOptions } from "./dashboards.js";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Append-only run journal. Everything a replay needs settles here:
 * ask results (including escalated ones and their answers), world reads,
 * runs, logs, reports, artifacts, holes and questions.
 */
export type JournalEntry =
  | { k: "ask"; key: string; phase?: string; agent: string; seq: number; prompt: string; typeName?: string; model?: string; result: unknown; sessionId?: string; tokens?: number; cachedTokens?: number; escalated?: { question: string; evidence?: string; answer: string } }
  | { k: "run"; key: string; phase?: string; cmd: string; args: string[]; result: { exitCode: number; stdout: string; stderr: string } }
  | { k: "glob"; key: string; pattern: string; result: string[] }
  | { k: "read"; key: string; file: string; result: string }
  | { k: "grep"; key: string; pattern: string; glob: string; result: string[] }
  | { k: "git"; key: string; base?: string; result: string[] }
  | { k: "log"; line: string }
  | { k: "report"; id?: string; item: unknown; tag?: string }
  | { k: "chart"; id: string; spec: ChartSpec; options?: ChartOptions }
  | { k: "phase"; name: string; seq: number }
  | { k: "artifact"; id: string; kind: "file" | "markdown" | "chart"; path?: string; title?: string; description?: string; primary?: boolean; version: number }
  | { k: "hole_open"; id: string; name: string; prompt: string }
  | { k: "hole_filled"; id: string; name: string }
  | { k: "question"; id: string; agent: string; question: string; evidence?: string; key?: string }
  | { k: "question_answer"; id: string; answer: string }
  | { k: "runtime"; runtime: CodexRuntime }
  | { k: "outcome"; result?: unknown; error?: unknown }
  | { k: "warning"; message: string }
  | { k: "status"; status: string; detail?: string };

const CACHE_KINDS = new Set(["ask", "run", "glob", "read", "grep", "git"]);

export class Journal {
  private entries: JournalEntry[] = [];
  private cacheMap = new Map<string, Extract<JournalEntry, { key: string }>>();
  private fd: number | undefined;
  private closed = false;
  private diskBytes = 0;
  private readonly filePath: string;

  constructor(runDir: string, readonly readOnly = false, openForAppend = true) {
    this.filePath = path.join(runDir, "journal.jsonl");
    if (fs.existsSync(this.filePath)) {
      const raw = fs.readFileSync(this.filePath);
      this.diskBytes = raw.length;
      for (const line of raw.toString("utf8").split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          this.appendRaw(JSON.parse(trimmed) as JournalEntry);
        } catch {
          // tolerate a torn final line after a crash: replay stops at the gap
        }
      }
    }
    if (!readOnly && openForAppend) this.fd = fs.openSync(this.filePath, "a");
  }

  /** Import finished work from another run's journal (AmendWorkflow). */
  static loadCache(runDir: string): Map<string, Extract<JournalEntry, { key: string }>> {
    const map = new Map<string, Extract<JournalEntry, { key: string }>>();
    const file = path.join(runDir, "journal.jsonl");
    if (!fs.existsSync(file)) return map;
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const entry = JSON.parse(trimmed) as JournalEntry;
        if (CACHE_KINDS.has(entry.k) && "key" in entry && entry.key !== undefined) {
          map.set(entry.key, entry as CacheEntry);
        }
      } catch {
        // torn tail: ignore
      }
    }
    return map;
  }

  append(entry: JournalEntry): void {
    if (this.readOnly) throw new Error("legacy journal is read-only");
    this.appendRaw(entry);
    if (this.closed) return;
    this.fd ??= fs.openSync(this.filePath, "a");
    this.diskBytes += fs.writeSync(this.fd, JSON.stringify(entry) + "\n");
  }

  isCurrent(): boolean {
    return this.diskBytes === (fs.statSync(this.filePath, { throwIfNoEntry: false })?.size ?? 0);
  }

  get(key: string): Extract<JournalEntry, { key: string }> | undefined {
    return this.cacheMap.get(key);
  }

  all(): readonly JournalEntry[] {
    return this.entries;
  }

  close(): void {
    this.closed = true;
    if (this.fd !== undefined) {
      fs.closeSync(this.fd);
      this.fd = undefined;
    }
  }

  private appendRaw(entry: JournalEntry): void {
    this.entries.push(entry);
    if (CACHE_KINDS.has(entry.k) && "key" in entry && entry.key !== undefined) {
      this.cacheMap.set(entry.key, entry as CacheEntry);
    }
  }
}

export type CacheEntry = Extract<JournalEntry, { key: string }>;
