import { lstatSync } from "node:fs";
import { join, relative, sep, win32 } from "node:path";
import { Deferred } from "./util.js";
import { projectKey, resolveInside, resolveProjectPath } from "./world.js";

const fold = (s: string) => process.platform === "win32" ? s.toLowerCase() : s;

export function pathsOverlap(a: string, b: string): boolean {
  a = fold(a);
  b = fold(b);
  return a === "." || b === "." || a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

export function normalizeWrites(workspace: string, writes: unknown): string[] {
  if (!Array.isArray(writes) || !writes.length) throw new Error("agent writes must be a non-empty array of project-relative paths");
  const root = resolveProjectPath(workspace);
  const paths = new Map<string, string>();
  for (const raw of writes) {
    if (typeof raw !== "string" || !raw.trim() || win32.parse(raw).root || raw.includes("\0")) {
      throw new Error("agent writes must be non-empty project-relative paths");
    }
    // Resolve links before processing '..', including when the final file is new.
    let current = root;
    for (const part of raw.split(/[\\/]/)) {
      if (!part || part === ".") continue;
      if (process.platform === "win32" && part !== ".." && /:|[. ]$/.test(part)) throw new Error("Invalid Windows path in agent writes");
      current = resolveInside(root, join(current, part));
      if (lstatSync(current, { throwIfNoEntry: false })) current = resolveInside(root, resolveProjectPath(current));
    }
    const name = relative(root, current).split(sep).join("/") || ".";
    paths.set(fold(name), name);
  }
  return [...paths.values()].sort();
}

interface WriteRequest {
  owner: object;
  workspace: string;
  paths?: string[];
  phase?: string;
  visitId?: string;
}

interface Ticket extends WriteRequest {
  ready: Deferred<void>;
  pending?: AbortController;
}

/** FIFO among conflicts only. Two legacy, undeclared writers keep their original parallelism. */
export class WriteQueue {
  private readonly tickets = new Set<Ticket>();

  busy(workspace: string): boolean {
    const key = projectKey(workspace);
    return [...this.tickets].some(ticket => ticket.workspace === key);
  }

  private blocked(ticket: Ticket): boolean {
    for (const prior of this.tickets) {
      if (prior === ticket) break;
      if (prior.workspace !== ticket.workspace || (!prior.paths && !ticket.paths)) continue;
      if (!prior.paths || !ticket.paths || prior.paths.some(a => ticket.paths!.some(b => pathsOverlap(a, b)))) return true;
    }
    return false;
  }

  waits(owner: object, phase: string): string[] | undefined {
    const ids = [...this.tickets].filter(t => t.owner === owner && t.phase === phase && !t.ready.settled).map(t => t.visitId ?? "");
    return ids.length ? [...new Set(ids)] : undefined;
  }

  cancel(owner: object, reason: unknown): void {
    for (const ticket of this.tickets) {
      if (ticket.owner !== owner || !ticket.pending) continue;
      ticket.pending.abort(reason);
      ticket.ready.reject(reason);
    }
  }

  async run<T>(request: WriteRequest, notify: () => void, task: (signal: AbortSignal, start: () => void) => Promise<T>): Promise<T> {
    const pending = new AbortController();
    const ticket: Ticket = { ...request, workspace: projectKey(request.workspace), ready: new Deferred<void>(), pending };
    if (!this.blocked(ticket)) ticket.ready.resolve();
    this.tickets.add(ticket);
    try {
      if (!ticket.ready.settled) {
        notify();
        await ticket.ready.promise;
        notify();
      }
      pending.signal.throwIfAborted();
      return await task(pending.signal, () => {
        pending.signal.throwIfAborted();
        ticket.pending = undefined;
      });
    } finally {
      this.tickets.delete(ticket);
      for (const next of this.tickets) {
        if (!next.ready.settled && !this.blocked(next)) next.ready.resolve();
      }
    }
  }
}
