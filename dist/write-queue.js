import { lstatSync } from "node:fs";
import { join, relative, sep, win32 } from "node:path";
import { Deferred } from "./util.js";
import { projectKey, resolveInside, resolveProjectPath } from "./world.js";
const fold = (s) => process.platform === "win32" ? s.toLowerCase() : s;
export function pathsOverlap(a, b) {
    a = fold(a);
    b = fold(b);
    return a === "." || b === "." || a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}
export function normalizeWrites(workspace, writes) {
    if (!Array.isArray(writes) || !writes.length)
        throw new Error("agent writes must be a non-empty array of project-relative paths");
    const root = resolveProjectPath(workspace);
    const paths = new Map();
    for (const raw of writes) {
        if (typeof raw !== "string" || !raw.trim() || win32.parse(raw).root || raw.includes("\0")) {
            throw new Error("agent writes must be non-empty project-relative paths");
        }
        // Resolve links before processing '..', including when the final file is new.
        let current = root;
        for (const part of raw.split(/[\\/]/)) {
            if (!part || part === ".")
                continue;
            if (process.platform === "win32" && part !== ".." && /:|[. ]$/.test(part))
                throw new Error("Invalid Windows path in agent writes");
            current = resolveInside(root, join(current, part));
            if (lstatSync(current, { throwIfNoEntry: false }))
                current = resolveInside(root, resolveProjectPath(current));
        }
        const name = relative(root, current).split(sep).join("/") || ".";
        paths.set(fold(name), name);
    }
    return [...paths.values()].sort();
}
/** FIFO among conflicts only. Two legacy, undeclared writers keep their original parallelism. */
export class WriteQueue {
    tickets = new Set();
    busy(workspace) {
        const key = projectKey(workspace);
        return [...this.tickets].some(ticket => ticket.workspace === key);
    }
    blocked(ticket) {
        for (const prior of this.tickets) {
            if (prior === ticket)
                break;
            if (prior.workspace !== ticket.workspace || (!prior.paths && !ticket.paths))
                continue;
            if (!prior.paths || !ticket.paths || prior.paths.some(a => ticket.paths.some(b => pathsOverlap(a, b))))
                return true;
        }
        return false;
    }
    waits(owner, phase) {
        const ids = [...this.tickets].filter(t => t.owner === owner && t.phase === phase && !t.ready.settled).map(t => t.visitId ?? "");
        return ids.length ? [...new Set(ids)] : undefined;
    }
    cancel(owner, reason) {
        for (const ticket of this.tickets) {
            if (ticket.owner !== owner || !ticket.pending)
                continue;
            ticket.pending.abort(reason);
            ticket.ready.reject(reason);
        }
    }
    async run(request, notify, task) {
        const pending = new AbortController();
        const ticket = { ...request, workspace: projectKey(request.workspace), ready: new Deferred(), pending };
        if (!this.blocked(ticket))
            ticket.ready.resolve();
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
        }
        finally {
            this.tickets.delete(ticket);
            for (const next of this.tickets) {
                if (!next.ready.settled && !this.blocked(next))
                    next.ready.resolve();
            }
        }
    }
}
