import { createHash } from "node:crypto";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

export function writeFileAtomic(file: string, value: string | Buffer): void {
  const temporary = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, value, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* Preserve the original replacement error. */ }
    throw error;
  }
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function shortHash(text: string, len = 8): string {
  return sha256(text).slice(0, len);
}

export function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

export function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

/** Extract the first balanced JSON object (or array) from text that may contain prose around it. */
export function extractJson(text: string): unknown | undefined {
  const trimmed = text.trim();
  const direct = tryParse(trimmed);
  if (direct !== undefined) return direct;
  // strip markdown fences
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  if (fence?.[1]) {
    const inner = tryParse(fence[1].trim());
    if (inner !== undefined) return inner;
  }
  // scan for the first balanced { ... } or [ ... ]
  for (const open of ["{", "["]) {
    const start = trimmed.indexOf(open);
    if (start === -1) continue;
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
        if (inStr) esc = true;
        continue;
      }
      if (ch === '"') inStr = !inStr;
      if (inStr) continue;
      if (ch === open) depth++;
      else if (ch === (open === "{" ? "}" : "]")) {
        depth--;
        if (depth === 0) {
          const candidate = trimmed.slice(start, i + 1);
          const parsed = tryParse(candidate);
          if (parsed !== undefined) return parsed;
          break;
        }
      }
    }
  }
  return undefined;
}

function tryParse(s: string): unknown | undefined {
  if (!s) return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/** Simple promise pool: run tasks with a bounded number of concurrent slots. */
export class Pool {
  private active = 0;
  private queue: (() => void)[] = [];
  constructor(private limit: number) {}

  resize(limit: number): void {
    this.limit = limit;
    this.wake();
  }

  private wake(): void {
    while (this.active < this.limit && this.queue.length > 0) {
      this.active++;
      this.queue.shift()!();
    }
  }

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        this.queue.splice(this.queue.indexOf(ready), 1);
        reject(signal!.reason);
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
    } finally {
      this.active--;
      this.wake();
    }
  }
}

export class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (value: T | PromiseLike<T>) => void;
  reject!: (reason?: unknown) => void;
  settled = false;
  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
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
    this.promise.catch(() => {});
  }
}

export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…[+${s.length - max} chars]`;
}

/**
 * Kill a process and everything it spawned. A bare child.kill() on Windows only
 * terminates the .cmd wrapper — node grandchildren keep running (and spending tokens).
 */
export function killProcessTree(child: { pid?: number; kill: (signal?: NodeJS.Signals | number) => unknown }): void {
  if (typeof child.pid === "number" && child.pid > 0 && process.platform === "win32") {
    try {
      const res = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      if (res.status === 0) return;
    } catch {
      // fall through to a direct kill
    }
  }
  try {
    child.kill("SIGKILL" as never);
  } catch {
    // already gone
  }
}
