import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { availableParallelism } from "node:os";
import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import { compileWorkflow, formatDiagnostics } from "./compiler.js";
import { buildExecSource, buildLiveHoleBody, spliceHoleFills } from "./transform.js";
import { validateResult } from "./result-schema.js";
import { estimate } from "./planner.js";
import { CHANNEL_BUFFER_LIMIT } from "./facade.js";
import { Journal } from "./journal.js";
import { analyzePhases } from "./graph.js";
import { Dashboards, renderChart } from "./dashboards.js";
import { ActivityStore, askActivityId, mergeUsage } from "./activity.js";
import { prepareCodexRuntime, resolveCodexLaunch } from "./launcher.js";
import { codexHome } from "./storage.js";
import * as world from "./world.js";
import { codexAsk, parseEscalation, isAskTimeout } from "./subagent.js";
import { ModelTurnError } from "./model-failure.js";
import { readCodexQuota } from "./quota-reset.js";
import { ModelSlots } from "./model-slots.js";
import { normalizeWrites, WriteQueue } from "./write-queue.js";
import { assertCleanBase, assertExternalStorage, assertWriter, collectPatch, isolationMode, readPatch, savePatch, writerCheckout, writerPath } from "./worktrees.js";
import { releaseCleanWriter } from "./maintenance.js";
import { integrate, integrationStatus, UNKNOWN_APPLY } from "./integration.js";
import { privatePatches } from "./run-export.js";
import { Deferred, Pool, extractJson, killProcessTree, newId, sha256, shortHash, truncate, writeFileAtomic } from "./util.js";
/**
 * Runs once inside the freshly created vm context. Everything the workflow script can
 * touch afterwards is realm-native: facade functions are defined here (their
 * .constructor is this realm's Function), and every value coming back from the host
 * bridge is JSON-cloned into the realm, so no host promise, error or object reference
 * ever reaches script code. Determinism is enforced here too: no Date, a throwing
 * Math.random. As defense in depth, the Function.prototype.constructor chain is cut.
 */
const REALM_BOOTSTRAP = String.raw `
(() => {
  const wf = globalThis.__wf;
  delete globalThis.__wf;
  const P = Promise;
  const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  const wrap = (hostPromise, receive = clone) => {
    const out = P.resolve(hostPromise).then(
      receive,
      (e) => {
        throw new Error(String((e && e.message) || e));
      },
    );
    // an abandoned facade call is the engine's UnawaitedWork to report, never an
    // unhandled realm rejection that could be misattributed to another live run
    out.catch(() => undefined);
    return out;
  };
  const pass = (v) => v; // realm values cross to the host by property reads, which are safe

  // Each function activation and loop pass owns its cursor. A later sibling
  // cannot change the visit captured at dispatch, even across an await.
  const frame = (parent, path = parent?.path ?? [], previous) => ({
    path, previous, parentVisitId: parent?.id, visits: new Map(parent?.visits),
    mark(name, branchId, marker) {
      this.id = this.previous = wf.phase?.(name, path, this.parentVisitId, this.previous, branchId);
      this.visits.set(name, this.id);
      if (marker !== undefined) this.visits.set(marker, this.id);
    },
    branch(id) {
      if (this.id) wf.trace?.(this.id, id);
      return id;
    },
    choose(id, value) {
      this.branch(id + (value ? "-then" : "-else"));
      return value;
    },
    loop(loop) {
      let iteration = 0, current, control, lastVisit;
      return {
        next() {
          if (current?.id) {
            lastVisit = current.id;
            if (control) wf.trace?.(lastVisit, undefined, control);
          }
          control = undefined;
          current = frame(this.parent, [...path, { loop, iteration: ++iteration }], current?.previous);
          return current;
        },
        parent: this,
        control(reason, value) { control = reason; return value; },
        end(reason) {
          if (current) {
            const visit = current.id ?? lastVisit;
            if (visit) wf.trace?.(visit, undefined, reason === "error" ? reason : control ?? reason);
            if (current.previous) this.parent.previous = current.previous;
            current = undefined;
          }
        }
      };
    }
  });
  const checkLoop = (loop) => {
    const problem = wf.checkLoop();
    if (problem !== undefined) throw new Error(problem);
    return loop?.next();
  };
  checkLoop.frame = frame;
  Object.defineProperty(globalThis, "__wfCheckLoop", { value: checkLoop });

  globalThis.phase = (name, cursor = frame(), branchId, marker) => cursor.mark(name, branchId, marker);
  globalThis.log = (...values) => wf.log(...values);
  globalThis.report = (item, tag, site, phase, visitId) => wf.report(pass(item), tag, site, phase, visitId);
  const agentMethods = new WeakMap();
  globalThis.agent = (name, opts) => {
    const handle = wf.agent(name, pass(opts));
    const api = { ask: (prompt, typeName, phase, visitId) => wrap(handle.ask(prompt, typeName, phase, visitId)) };
    agentMethods.set(api, api.ask);
    return api;
  };
  globalThis.__wfPrepareAsk = (receiver, typeName, phase, optionalReceiver = false, optionalMethod = false, visitId) => {
    if (optionalReceiver && receiver == null) return undefined;
    const method = receiver.ask;
    if (optionalMethod && method == null) return undefined;
    return (prompt) => Reflect.apply(method, receiver, agentMethods.get(receiver) === method ? [prompt, typeName, phase, visitId] : [prompt]);
  };
  globalThis.hole = (name, prompt, body, bindings, parent, branchId) => {
    const cursor = frame(parent);
    if (body !== undefined) {
      cursor.mark(name, branchId);
      return P.resolve(cursor).then(body);
    }
    return wrap(wf.hole(name, prompt, bindings), (resume) => {
      cursor.mark(name, branchId);
      return resume(cursor);
    });
  };
  globalThis.future = (body) => P.resolve().then(body);
  globalThis.model = (key, table) => ({ __wfModel: table[key] });
  globalThis.channel = (name) => {
    const ch = wf.channel(name);
    return {
      send: (item) => {
        const problem = ch.send(pass(item));
        if (problem !== undefined) throw new Error(problem);
      },
      close: () => ch.close(),
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          const r = await ch.next();
          return { value: clone(r.value), done: r.done };
        },
      }),
    };
  };
  globalThis.artifact = {
    file: (id, p, o) => wrap(wf.artifactFile(id, p, pass(o))),
    markdown: (id, content, o) => wrap(wf.artifactMarkdown(id, content, pass(o))),
    chart: (id, spec, o) => wrap(wf.artifactChart(id, pass(spec), pass(o))),
  };
  globalThis.run = wf.runInfo ? clone(wf.runInfo()) : undefined;
  globalThis.args = wf.argsValue ? clone(wf.argsValue()) : {};
  const deferWorld = (action) => wrap(P.resolve().then(action));
  globalThis.world = { run: (cmd, args, o, phase, site, visitId) => deferWorld(() => wf.worldRun(cmd, pass(args), pass(o), phase, site, visitId)) };
  globalThis.files = {
    glob: (pattern) => deferWorld(() => wf.filesGlob(pattern)),
    read: (file, o) => deferWorld(() => wf.filesRead(file, pass(o))),
    grep: (pattern, glob, o) => deferWorld(() => wf.filesGrep(pattern, glob, pass(o))),
    grepMatches: (pattern, glob, o) => deferWorld(() => wf.filesGrepMatches(pattern, glob, pass(o))),
  };
  globalThis.git = {
    changedFiles: (base) => deferWorld(() => wf.gitChanged(base)),
    status: () => deferWorld(() => wf.gitStatus()),
    diff: (base) => deferWorld(() => wf.gitDiff(base)),
    log: (o) => deferWorld(() => wf.gitLog(pass(o))),
  };

  // determinism: no clock, no randomness
  globalThis.Date = undefined;
  Math.random = () => { throw new Error("Math.random is not allowed: a replayed run must be deterministic"); };

  // defense in depth: cut the .constructor.constructor escape chain in this realm
  try {
    Object.defineProperty(Function.prototype, "constructor", { value: undefined, configurable: false, writable: false });
  } catch (e) { /* engines that keep it non-configurable simply keep the chain, which the realm isolation already covers */ }
})();
`;
const onUnhandledWorkflowRejection = new AsyncLocalStorage();
const TERMINAL_STATUSES = new Set(["completed", "errored", "superseded", "stopped"]);
const RUN_ID = /^wf-[a-z0-9]+-[a-z0-9]+$/;
const RUN_OWNER = /^\.owner-([1-9][0-9]*)-[a-z0-9]+-[a-z0-9]+$/;
const AMEND_SUCCESSOR = "amend-successor";
const DISPATCH_PAUSED = Symbol("dispatch paused");
function committedAmendment(dir) {
    const file = path.join(dir, AMEND_SUCCESSOR);
    if (!fs.existsSync(file))
        return;
    const commit = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof commit?.id !== "string" || !RUN_ID.test(commit.id) || typeof commit.createdAt !== "string") {
        throw new Error(`Invalid amendment commit in ${dir}`);
    }
    return commit;
}
function isCommittedSuccessor(dir, meta) {
    return !!meta.supersedes && RUN_ID.test(meta.supersedes) &&
        committedAmendment(path.join(path.dirname(dir), meta.supersedes))?.id === meta.id;
}
function loadRunMeta(dir, serializedMeta) {
    const meta = JSON.parse(serializedMeta);
    if (meta.amendmentCandidate) {
        if (!isCommittedSuccessor(dir, meta))
            return;
        delete meta.amendmentCandidate;
    }
    const successor = committedAmendment(dir);
    if (successor) {
        meta.supersededBy = successor.id;
        meta.status = "superseded";
        delete meta.pauseState;
        meta.finishedAt ??= successor.createdAt;
        delete meta.quotaResumeAt;
        delete meta.quotaResumeContext;
    }
    return meta;
}
export function executionState(dir, status, local, readOnly) {
    if (local)
        return "local";
    if (status !== "running" && status !== "waiting_holes")
        return "idle";
    if (readOnly)
        return "unknown";
    try {
        let uncertain = false;
        for (const entry of fs.readdirSync(dir)) {
            const match = RUN_OWNER.exec(entry);
            if (!match)
                continue;
            try {
                process.kill(Number(match[1]), 0);
                return "other_session";
            }
            catch (error) {
                const code = error.code;
                if (code === "EPERM")
                    return "other_session";
                if (code !== "ESRCH")
                    uncertain = true;
            }
        }
        return uncertain ? "unknown" : "interrupted";
    }
    catch {
        return "unknown";
    }
}
export class WorkflowOwnershipError extends Error {
}
export function acquireWorkflowOwner(dir, resource) {
    const marker = `.${newId(`owner-${process.pid}`)}`;
    const release = () => fs.rmSync(path.join(dir, marker), { force: true });
    // Publish a unique marker before scanning. Contenders may both back off, but cannot both enter.
    fs.writeFileSync(path.join(dir, marker), "", { flag: "wx", mode: 0o600 });
    try {
        for (const other of fs.readdirSync(dir)) {
            const owner = RUN_OWNER.exec(other);
            if (!owner || other === marker)
                continue;
            try {
                process.kill(Number(owner[1]), 0);
            }
            catch (error) {
                if (error.code === "ESRCH") {
                    fs.rmSync(path.join(dir, other), { force: true });
                    continue;
                }
            }
            throw new WorkflowOwnershipError(`${resource} is owned by another MCP session; retry after it releases ownership`);
        }
        return release;
    }
    catch (error) {
        release();
        throw error;
    }
}
process.on("unhandledRejection", (reason) => onUnhandledWorkflowRejection.getStore()?.(reason));
function attemptKey({ executionId, askId, attempt }) {
    return `${executionId ?? ""}:${askId}:${attempt}`;
}
function usageBy(rows, key) {
    const groups = new Map();
    for (const row of rows) {
        const id = row[key] || undefined;
        const group = groups.get(id) ?? { [key]: id };
        if (row.tokens !== undefined)
            group.tokens = (group.tokens ?? 0) + row.tokens;
        if (row.cachedTokens !== undefined)
            group.cachedTokens = (group.cachedTokens ?? 0) + row.cachedTokens;
        groups.set(id, group);
    }
    return [...groups.values()];
}
export class WfRun {
    events = new EventEmitter();
    id;
    dir;
    readOnly;
    meta;
    journal;
    importedCache;
    importedReplayOrder;
    replayQueue = [];
    compile;
    runtimePromise;
    quotaCheck;
    autoResumeQuota;
    activity;
    serializedMeta;
    onStart;
    releaseOwner;
    ownershipUsers = 0;
    executing = false;
    settled = false;
    mainPending = false;
    opSeq = 0;
    pendingOps = new Map();
    graphSource = "";
    graphCache;
    askPool;
    sharedAskPool;
    writeQueue;
    writerPatches = new Map();
    readerSlots = new AbortController();
    modelSlots;
    agentNames = new Set();
    anonCounter = 0;
    phaseSeq = 0;
    phaseNames = new Set();
    children = new Set();
    dispatchGate;
    channels = new Set();
    questionSeq = 0;
    /** Phase marker seen last; asks and world.runs are attributed to it as an approximate timeline. */
    currentPhase = "";
    /** Bumped per execution: an op left over from a stopped execution never journals. */
    execGeneration = 0;
    executionId = "";
    phaseStats = new Map();
    worldOccurrences = new Map();
    worldState = "";
    /** Resolved by finish(); lets startExecution give up on a main promise that can never settle. */
    abandonedSignal = new Deferred();
    // live view, rebuilt from the journal when loading a run from disk
    holesPending = new Map();
    executionContext;
    liveHoles = new Map();
    liveFillBodies = new Map();
    questionsPending = new Map();
    logTail = [];
    reports = [];
    dashboards = new Dashboards();
    reportIds = new Set();
    reportCounts = new Map();
    artifacts = [];
    warnings = new Set();
    replayedAsks = 0;
    result;
    error;
    isLive() {
        return this.executing && !this.settled && this.mainPending;
    }
    constructor(opts) {
        this.id = opts.meta.id;
        this.dir = opts.dir;
        this.readOnly = opts.readOnly ?? false;
        this.meta = opts.meta;
        this.serializedMeta = opts.serializedMeta;
        this.onStart = opts.onStart;
        this.askPool = new Pool(opts.meta.maxConcurrency);
        this.sharedAskPool = opts.sharedAskPool ?? new Pool(opts.meta.maxConcurrency);
        this.writeQueue = opts.writeQueue ?? new WriteQueue();
        this.modelSlots = opts.modelSlots;
        this.autoResumeQuota = opts.autoResumeQuota ?? false;
        this.journal = new Journal(opts.dir, this.readOnly, opts.serializedMeta === undefined);
        this.activity = new ActivityStore(opts.dir, this.readOnly);
        this.importedCache = opts.importedCache;
        this.rebuildLiveView();
        this.events.setMaxListeners(50);
    }
    matchesStoredState(dir, serializedMeta) {
        return this.dir === dir && this.serializedMeta === serializedMeta && this.journal.isCurrent();
    }
    assertWritable() {
        if (this.readOnly)
            throw new Error(`legacy run ${this.id} is read-only; it cannot be changed or resumed`);
    }
    withOwnership(action) {
        this.assertWritable();
        if (!this.releaseOwner) {
            const release = acquireWorkflowOwner(this.dir, `run ${this.id}`);
            try {
                const stored = fs.readFileSync(path.join(this.dir, "meta.json"), "utf8");
                const successor = committedAmendment(this.dir);
                if (!this.matchesStoredState(this.dir, stored) || (successor && this.meta.supersededBy !== successor.id)) {
                    throw new Error(`run ${this.id} changed since it was read; retry the operation`);
                }
            }
            catch (error) {
                release();
                throw error;
            }
            this.releaseOwner = release;
        }
        this.ownershipUsers++;
        try {
            return action();
        }
        finally {
            this.ownershipUsers--;
            this.releaseOwnerIfIdle();
        }
    }
    releaseOwnerIfIdle() {
        if (!this.executing && this.ownershipUsers === 0 && this.releaseOwner) {
            this.releaseOwner();
            this.releaseOwner = undefined;
        }
    }
    // ---------------------------------------------------------------- lifecycle
    writeWarning() {
        if (this.meta.isolation && integrationStatus(this.journal)?.status === "unknown")
            return UNKNOWN_APPLY;
        const write = this.journal.unfinishedWrite;
        const target = this.meta.isolation ? "the retained writer worktrees beside the run script" : "the workspace diff";
        if (write)
            return `The outcome of writable ask ${write.askId} (attempt ${write.attempt}) is unknown. Check ${target} and any external effects. If still running, use workflow_stop. Only after owner review, use workflow_rerun and approve a fresh start.`;
    }
    assertCanReplay() {
        const warning = this.writeWarning();
        if (warning)
            throw new Error(this.isLive() ? "Wait for the active writable ask to finish before restarting the workflow." : warning);
    }
    async startExecution() {
        return this.withOwnership(() => {
            if (this.executing)
                throw new Error(`run ${this.id} is already executing`);
            this.assertCanReplay();
            this.onStart?.(this);
            return this.execute();
        });
    }
    async execute() {
        this.executing = true;
        const generation = ++this.execGeneration;
        this.executionId = newId("exec");
        let context;
        try {
            this.meta.startedAt ??= new Date().toISOString();
            this.activity.beginExecution(this.executionId, this.meta.startedAt);
            this.runtimePromise = undefined;
            this.quotaCheck = undefined;
            this.result = undefined;
            this.error = undefined;
            this.stopped = false;
            this.settled = false;
            this.abandonedSignal = new Deferred();
            this.mainPending = false;
            this.pendingOps.clear();
            this.holesPending.clear();
            this.liveHoles.clear();
            this.liveFillBodies.clear();
            this.questionsPending.clear();
            this.channels.clear();
            this.agentNames.clear();
            this.writerPatches.clear();
            for (const patch of this.meta.patches ?? [])
                this.writerPatches.set(patch.agent, patch);
            this.currentPhase = "";
            this.phaseStats = new Map();
            this.worldOccurrences.clear();
            this.worldState = "";
            this.anonCounter = 0;
            this.phaseSeq = 0;
            this.reportCounts.clear();
            this.replayedAsks = 0;
            this.live(`--- run "${this.meta.name}" (${this.id}) ${this.journal.all().length > 0 ? "resumed" : "started"} ---`);
            this.meta.finishedAt = undefined;
            this.meta.progress = undefined;
            this.meta.modelFailure = undefined;
            if (this.meta.pauseState)
                this.meta.pauseState = "paused";
            this.setStatus("running");
            if (this.meta.isolation) {
                if (this.meta.isolation !== "worktree" || this.meta.sandbox !== "workspace-write" || !this.meta.baseHead || this.meta.worldCommands !== "deny") {
                    throw new Error("Invalid isolated run settings.");
                }
                assertCleanBase(this.meta.workspace, this.meta.baseHead);
            }
            const source = fs.readFileSync(this.meta.scriptPath, "utf8");
            if (this.meta.scriptDigest && sha256(source) !== this.meta.scriptDigest) {
                this.failRun({ name: "ScriptChanged", message: "Workflow script changed since preparation. Prepare an amendment to apply the new source." });
                return;
            }
            const compiled = compileWorkflow(this.meta.scriptPath, source, "run");
            this.compile = compiled;
            if (!compiled.ok) {
                this.failRun({ name: "ScriptError", message: `the script no longer compiles:\n${formatDiagnostics(compiled.diagnostics)}` });
                return;
            }
            this.meta.estimatedUSD ??= estimate(compiled, source.length, this.meta.maxConcurrency, this.meta.maxTokens, this.meta.isolation).costUSD;
            if (this.meta.worldCommands === "deny" && compiled.commands.length) {
                this.failRun({ name: "CommandDenied", message: "External command execution is denied for this workflow." });
                return;
            }
            const execJs = buildExecSource(source, compiled.holeBindings);
            const sandbox = this.buildSandbox();
            context = sandbox;
            this.executionContext = sandbox;
            const script = new vm.Script(execJs, { filename: this.meta.scriptPath });
            const onUnhandled = (reason) => {
                if (generation !== this.execGeneration || !this.isLive())
                    return;
                this.failRun({ name: "UnhandledRejection", message: truncate(serializeError(reason).message, 2000) });
            };
            const main = onUnhandledWorkflowRejection.run(onUnhandled, () => script.runInContext(sandbox, { timeout: WORKFLOW_SYNC_TIMEOUT_MS }));
            this.mainPending = true;
            main.catch(() => undefined); // post-abandonment rejections must not kill the host
            const raced = await Promise.race([
                main.then((v) => ({ settled: true, value: v }), (e) => ({ settled: true, error: e })),
                this.abandonedSignal.promise.then(() => ({ settled: false })),
            ]);
            if (!raced.settled || generation !== this.execGeneration)
                return; // finish() already recorded the outcome
            if ("error" in raced)
                this.failRun(serializeError(raced.error));
            else
                await this.settleSuccess(raced.value, generation);
        }
        catch (err) {
            if (generation === this.execGeneration)
                this.failRun(serializeError(err));
        }
        finally {
            if (context && this.executionContext === context) {
                this.executionContext = undefined;
                this.liveHoles.clear();
                this.liveFillBodies.clear();
            }
        }
    }
    async settleSuccess(result, generation) {
        if (this.stopped) {
            this.finish("stopped");
            return;
        }
        const openChannel = [...this.channels.values()].find((c) => !c.closed);
        if (openChannel) {
            this.failRun({
                name: "ChannelDeadlock",
                message: `channel "${openChannel.name}" was never closed: the producing stage must close it in a finally`,
            });
            return;
        }
        if (this.pendingOps.size > 0) {
            const labels = [...this.pendingOps.values()].map((p) => p.label).slice(0, 5).join(", ");
            this.failRun({
                name: "UnawaitedWork",
                message: `${this.pendingOps.size} facade call(s) were started but never awaited (${labels}${this.pendingOps.size > 5 ? ", …" : ""}) — every ask/world.run/files call must be awaited`,
            });
            return;
        }
        try {
            if (result !== undefined) {
                const encoded = JSON.stringify(result);
                if (encoded === undefined)
                    throw new TypeError("Unsupported top-level return type");
                this.result = JSON.parse(encoded);
            }
        }
        catch (error) {
            this.failRun({
                name: "ResultNotSerializable",
                message: `The workflow return value must be JSON serializable. ${serializeError(error).message}`,
            });
            return;
        }
        if (this.meta.isolation && !this.holesPending.size) {
            const review = await integrate(this, (cwd, digest, prompt) => this.makeAgent("@integration-review", { readOnly: true }, { cwd, digest }).ask(prompt, undefined, ""));
            if (generation !== this.execGeneration)
                return;
            if (this.stopped) {
                this.finish("stopped");
                return;
            }
            this.journal.append({ k: "integration", ...review });
        }
        this.mainPending = false;
        this.finish(this.holesPending.size > 0 ? "waiting_holes" : "completed");
    }
    failRun(error) {
        this.withOwnership(() => {
            this.mainPending = false;
            if (this.stopped) {
                this.finish("stopped");
                return;
            }
            this.error = error;
            this.finish("errored");
        });
    }
    finish(status) {
        const abandoned = this.abandonedSignal;
        this.executing = false;
        this.settled = true;
        // An orphaned Codex process must never settle a stopped execution's ask.
        this.execGeneration++;
        this.cancelPendingDispatch();
        try {
            this.activity.finishPending("stopped", `run ${status}`);
            this.killChildren();
            this.releaseDispatchGate();
            if (status !== "waiting_holes" && status !== "stopped")
                delete this.meta.pauseState;
            else if (this.meta.pauseState)
                this.meta.pauseState = "paused";
            this.meta.status = status;
            const { tokens, attempts } = this.observedUsage();
            this.meta.progress = this.progress(undefined, tokens);
            if (this.replayedAsks)
                this.meta.replayedAsks = this.replayedAsks;
            if (status === "completed") {
                // An empty list marks incomplete usage or unknown routing, never a fallback to the default.
                const models = new Set();
                for (const attempt of attempts.values()) {
                    if (!attempt.model || attempt.tokens === undefined) {
                        models.clear();
                        break;
                    }
                    models.add(attempt.model);
                }
                this.meta.models = [...models].sort();
            }
            if (status !== "waiting_holes")
                this.meta.finishedAt = new Date().toISOString();
            this.journal.append({ k: "outcome", result: this.result, error: this.error });
            this.journal.append({
                k: "status",
                status,
                detail: status === "superseded" ? this.meta.supersededBy : status === "completed" || status === "waiting_holes" ? undefined : this.error ? stringify(this.error) : this.meta.stopReason,
            });
            this.saveMeta();
            if (status === "completed" && this.meta.isolation) {
                for (const patch of this.meta.patches ?? []) {
                    try {
                        releaseCleanWriter(this.dir, this.meta.workspace, patch);
                    }
                    catch {
                        this.live("Retained writer worktree for inspection: " + patch.agent);
                    }
                }
            }
            this.live(status === "completed"
                ? `status: completed — ${truncate(stringify(this.result), 300)}`
                : status === "errored"
                    ? `status: errored — ${truncate(stringify(this.error), 300)}`
                    : `status: ${status}${this.meta.stopReason ? ` (${this.meta.stopReason})` : ""}`);
        }
        finally {
            abandoned.resolve();
            this.releaseOwnerIfIdle();
        }
        this.notify();
    }
    stopped = false;
    pause() {
        this.withOwnership(() => {
            const { status, quotaResumeAt } = this.meta;
            if (this.executing && this.stopped)
                throw new Error(`run ${this.id} is stopping`);
            if (this.meta.pauseState === "paused")
                return;
            if (status !== "running" && status !== "waiting_holes" && !(status === "stopped" && quotaResumeAt !== undefined)) {
                throw new Error(`run ${this.id} is ${status}; only a running, waiting or quota-scheduled run can pause`);
            }
            this.setPauseState(this.children.size ? "pausing" : "paused");
        });
    }
    setPauseState(state) {
        const previous = this.meta.pauseState;
        if (previous === state)
            return;
        this.meta.pauseState = state;
        try {
            this.saveMeta();
        }
        catch (error) {
            this.meta.pauseState = previous;
            throw error;
        }
        if (!state)
            this.releaseDispatchGate();
        else
            this.cancelPendingDispatch();
        this.notify();
    }
    cancelPendingDispatch() {
        this.writeQueue.cancel(this, DISPATCH_PAUSED);
        this.readerSlots.abort(DISPATCH_PAUSED);
        this.readerSlots = new AbortController();
    }
    releaseDispatchGate() {
        this.dispatchGate?.resolve();
        this.dispatchGate = undefined;
    }
    trackChild(child) {
        this.children.add(child);
        child.once("close", () => {
            if (this.children.delete(child) && !this.children.size && this.meta.pauseState === "pausing") {
                try {
                    this.setPauseState("paused");
                }
                catch (error) {
                    this.recordWarning(`The queue is held but its paused state could not be saved: ${errLike(error).message}`);
                }
            }
        });
    }
    checkDispatch(generation) {
        if (generation !== this.execGeneration || this.stopped)
            throw new Error("Run stopped before dispatch.");
        if (this.meta.pauseState)
            throw DISPATCH_PAUSED;
    }
    scheduleWrite(writes, phase, visitId, task) {
        const paths = writes ?? (this.compile?.writes.length ? ["."] : undefined);
        return this.writeQueue.run({ owner: this, workspace: this.meta.workspace, paths, phase, visitId }, () => this.notify(), task);
    }
    async dispatch(generation, task) {
        for (;;) {
            try {
                this.checkDispatch(generation);
                return await task();
            }
            catch (error) {
                if (error !== DISPATCH_PAUSED)
                    throw error;
                // A pause during acquisition must unwind every pool before we wait.
                if (generation === this.execGeneration && this.meta.pauseState) {
                    await (this.dispatchGate ??= new Deferred()).promise;
                }
            }
        }
    }
    stop(reason) {
        this.withOwnership(() => this.stopOwned(reason));
    }
    stopOwned(reason, quotaResume) {
        if (TERMINAL_STATUSES.has(this.meta.status)) {
            if (this.meta.status === "stopped" && (this.meta.quotaResumeAt !== undefined || this.meta.pauseState)) {
                delete this.meta.pauseState;
                delete this.meta.quotaResumeAt;
                delete this.meta.quotaResumeContext;
                this.saveMeta();
                this.notify();
            }
            return;
        }
        this.stopped = true;
        if (this.meta.modelFailure?.category !== "quota")
            delete this.meta.pauseState;
        this.releaseDispatchGate();
        this.meta.stopReason = reason;
        this.meta.quotaResumeAt = quotaResume?.at;
        this.meta.quotaResumeContext = quotaResume && { home: codexHome(), accountHash: quotaResume.accountHash };
        this.killChildren();
        for (const q of this.questionsPending.values()) {
            q.deferred.reject(new Error(`run stopped while the question waited`));
        }
        // wake parked channel consumers so their stages end instead of hanging the script
        for (const ch of this.channels) {
            if (!ch.closed) {
                ch.closed = true;
                for (const w of ch.waiters)
                    w.resolve({ value: undefined, done: true });
                ch.waiters = [];
            }
        }
        if (this.meta.supersededBy) {
            this.finish("superseded");
        }
        else if (!this.executing) {
            this.finish("stopped");
        }
        else {
            // in-flight ops reject via killed children; if the main promise still cannot settle, force it
            setImmediate(() => {
                if (this.executing && this.stopped)
                    this.finish("stopped");
            });
        }
    }
    resume() {
        this.withOwnership(() => {
            if (!this.meta.startedAt && !isCommittedSuccessor(this.dir, this.meta)) {
                if (this.meta.plan)
                    throw new Error("An unstarted plan requires an approved draft.");
                if (this.meta.rerunOf)
                    throw new Error("An unstarted rerun requires an approved draft.");
                if (this.meta.isolation)
                    throw new Error("An isolated run requires an approved draft.");
            }
            if (this.meta.isolation)
                assertCleanBase(this.meta.workspace, this.meta.baseHead);
            if (this.executing && this.meta.pauseState && !this.stopped) {
                this.setPauseState();
                return;
            }
            if (this.executing)
                throw new Error(`run ${this.id} is executing in this process`);
            this.assertCanReplay();
            if (this.meta.status !== "stopped" && this.meta.status !== "running" && this.meta.status !== "waiting_holes") {
                throw new Error(`run ${this.id} is ${this.meta.status}; only a stopped or interrupted run resumes (an errored run needs workflow_amend, a completed one another amendment)`);
            }
            this.stopped = false;
            this.meta.stopReason = undefined;
            delete this.meta.pauseState;
            void this.startExecution();
        });
    }
    canAutoResumeQuota() {
        const { sandbox, worldCommands, quotaAutoResumes, maxTokens } = this.meta;
        return this.autoResumeQuota && !this.meta.pauseState && sandbox === "read-only" && worldCommands === "deny" && !this.journal.unfinishedWrite &&
            !quotaAutoResumes && (maxTokens === undefined || this.spentTokens() < maxTokens);
    }
    async resumeAfterQuota(now, signal) {
        const { quotaResumeAt, quotaResumeContext, codexRuntime, status, stopReason, modelFailure, scriptDigest, workspace } = this.meta;
        if (this.readOnly || status !== "stopped" || stopReason !== "model_quota" ||
            modelFailure?.category !== "quota" || quotaResumeAt === undefined ||
            !Number.isSafeInteger(quotaResumeAt) || quotaResumeAt <= 0 || quotaResumeAt > now)
            return false;
        if (!this.canAutoResumeQuota() || !scriptDigest || this.meta.supersededBy ||
            !fs.statSync(workspace, { throwIfNoEntry: false })?.isDirectory() ||
            !codexRuntime || quotaResumeContext?.home !== codexHome())
            return false;
        const launch = resolveCodexLaunch({ cwd: workspace });
        if (codexRuntime.command !== launch.command ||
            JSON.stringify(codexRuntime.argsPrefix) !== JSON.stringify(launch.argsPrefix))
            return false;
        const quota = await readCodexQuota(codexRuntime, workspace);
        if (signal?.aborted || !quota || quota.accountHash !== quotaResumeContext.accountHash)
            return false;
        return this.withOwnership(() => {
            if (this.meta.status !== "stopped" || this.meta.quotaResumeAt !== quotaResumeAt ||
                this.meta.quotaResumeContext !== quotaResumeContext || !this.canAutoResumeQuota())
                return false;
            if (quota.usageAllowed !== true) {
                const nextCheck = quota.resetAt === undefined ? 0 : quota.resetAt + 60_000;
                if (nextCheck > now) {
                    this.meta.quotaResumeAt = nextCheck;
                    this.saveMeta();
                    this.notify();
                }
                return false;
            }
            this.meta.quotaAutoResumes = 1;
            this.resume();
            return true;
        });
    }
    setMaxConcurrency(limit) {
        this.withOwnership(() => {
            if (!Number.isInteger(limit) || limit < 1 || limit > 64)
                throw new Error("max_concurrency must be an integer from 1 to 64");
            if (this.meta.status === "completed" || this.meta.status === "errored") {
                throw new Error(`run ${this.id} is ${this.meta.status}; prepare an amendment to change concurrency`);
            }
            const { maxConcurrency, effectiveConcurrency } = this.meta;
            if (this.meta.startedAt && maxConcurrency !== limit)
                this.meta.effectiveConcurrency = null;
            this.meta.maxConcurrency = limit;
            try {
                this.saveMeta();
            }
            catch (error) {
                Object.assign(this.meta, { maxConcurrency, effectiveConcurrency });
                throw error;
            }
            this.askPool.resize(limit);
            this.notify();
        });
    }
    fillHole(holeName, fillText, prepared) {
        return this.withOwnership(() => this.fillOwnedHole(holeName, fillText, prepared));
    }
    fillOwnedHole(holeName, fillText, prepared) {
        if (!this.holesPending.size && !this.journal.all().some((e) => e.k === "hole_open")) {
            throw new Error(`run ${this.id} has no holes to fill`);
        }
        const scriptPath = this.meta.scriptPath;
        const source = fs.readFileSync(scriptPath, "utf8");
        const beforeDigest = sha256(source);
        const drift = { ok: false, diagnostics: "Workflow source changed before the hole fill could be applied. Prepare the fill again." };
        if ((prepared && prepared.beforeDigest !== beforeDigest) ||
            (this.meta.scriptDigest && this.meta.scriptDigest !== beforeDigest))
            return drift;
        const { source: splicedSource, spliced } = spliceHoleFills(source, { [holeName]: fillText });
        if (!spliced.includes(holeName)) {
            return { ok: false, diagnostics: `no unfilled hole named "${holeName}" in this run's script` };
        }
        if (prepared && prepared.source !== splicedSource)
            return drift;
        const nextSource = prepared?.source ?? splicedSource;
        const compiled = compileWorkflow(scriptPath, nextSource, "run");
        if (!compiled.ok) {
            return { ok: false, diagnostics: formatDiagnostics(compiled.diagnostics) };
        }
        const id = `hole#${shortHash(holeName)}`;
        const context = this.executionContext;
        const parked = this.liveHoles.get(id);
        let liveFill;
        if (this.executing && context && parked?.length && parked.every((hole) => hole.bindings !== undefined)) {
            const body = buildLiveHoleBody(source, nextSource, holeName, compiled.holeBindings);
            if (body) {
                try {
                    const release = parked.map(({ bindings, resume }) => {
                        const continuation = this.compileHoleBody(body, context, bindings);
                        return () => resume.resolve(continuation);
                    });
                    liveFill = { body, release };
                }
                catch {
                    // A body that cannot run with a captured environment is replayed from source.
                }
            }
        }
        if (!liveFill)
            this.assertCanReplay();
        if (sha256(fs.readFileSync(scriptPath, "utf8")) !== beforeDigest)
            return drift;
        const afterDigest = sha256(nextSource);
        this.journal.append({ k: "hole_fill_started", id, name: holeName, beforeDigest, afterDigest });
        writeFileAtomic(scriptPath, nextSource);
        try {
            this.journal.append({ k: "hole_filled", id, name: holeName });
        }
        catch (error) {
            try {
                writeFileAtomic(scriptPath, source);
            }
            catch (rollbackError) {
                throw new AggregateError([error, rollbackError], "Could not commit or roll back the workflow hole fill.");
            }
            throw error;
        }
        this.meta.scriptDigest = afterDigest;
        this.saveMeta();
        this.holesPending.delete(id);
        if (liveFill) {
            this.compile = compiled;
            this.liveHoles.delete(id);
            this.liveFillBodies.set(id, liveFill.body);
            this.live(`hole "${holeName}" filled in the running workflow`);
            for (const release of liveFill.release)
                release();
            this.notify();
            return { ok: true, restarted: false };
        }
        if (this.meta.status === "stopped")
            return { ok: true, restarted: false };
        this.live(`hole "${holeName}" filled; replaying from the journal`);
        if (this.executing)
            this.finish("waiting_holes");
        void this.startExecution();
        return { ok: true, restarted: true };
    }
    compileHoleBody(body, context, bindings) {
        // Only the typechecked workflow body is compiled. The continuation
        // and its lexical accessors belong to the same realm as the parked workflow.
        return vm.compileFunction(body, [], {
            filename: this.meta.scriptPath,
            parsingContext: context,
            contextExtensions: [bindings],
        });
    }
    answerQuestion(questionId, answer) {
        this.withOwnership(() => {
            const q = this.questionsPending.get(questionId);
            if (!q) {
                throw new Error(`no pending question "${questionId}" in run ${this.id}`);
            }
            this.questionsPending.delete(questionId);
            this.journal.append({ k: "question_answer", id: questionId, answer });
            this.live(`answer to ${questionId}: ${truncate(answer, 300)}`);
            q.deferred.resolve(answer);
            this.notify();
        });
    }
    supersede(successorId) {
        this.withOwnership(() => {
            this.meta.supersededBy = successorId;
            delete this.meta.pauseState;
            if (TERMINAL_STATUSES.has(this.meta.status))
                this.setStatus("superseded", successorId);
            else
                this.stopOwned("superseded");
        });
    }
    // ------------------------------------------------------------------ sandbox
    /**
     * The bridge is the ONLY host object placed in the sandbox; a bootstrap script runs
     * inside the vm realm, defines the whole facade as realm-native functions, clones every
     * value crossing back into the realm (so no host promise/object is ever reachable from
     * script code — that is what closed the `.constructor.constructor` escape), and drops
     * the bridge from the global.
     */
    buildBridge() {
        const generation = this.execGeneration;
        const bridge = {
            phase: (name, path, parentVisitId, previousVisitId, branchId) => {
                const visitId = "phase-" + this.journal.all().length;
                const loopPath = Array.from(path, ({ loop, iteration }) => ({ loop, iteration }));
                this.journal.append({
                    k: "phase", name, seq: this.phaseSeq++, visitId, loopPath, ...loopPath.at(-1),
                    ...(parentVisitId && { parentVisitId }), ...(previousVisitId && { previousVisitId }), ...(branchId && { branchId }),
                });
                if (this.phaseNames.size < 200)
                    this.phaseNames.add(name);
                this.currentPhase = name;
                this.live(`phase: ${name}`);
                this.notify();
                return visitId;
            },
            trace: (visitId, branchId, exitReason) => {
                this.journal.append({ k: "trace", visitId, branchId, exitReason });
            },
            log: (...values) => {
                const line = values.map((v) => (typeof v === "string" ? v : stringify(v))).join(" ");
                this.journal.append({ k: "log", line });
                this.logTail.push(line);
                if (this.logTail.length > 400)
                    this.logTail.splice(0, this.logTail.length - 400);
                this.live(line);
            },
            report: (item, tag, site, _phase, visitId) => this.recordReport(item, tag, site, visitId),
            agent: (name, opts) => this.makeAgent(name, opts),
            hole: (name, prompt, bindings) => this.makeHole(name, prompt, bindings),
            channel: (name) => this.makeChannel(name),
            artifactFile: (id, p, o) => this.artifactFile(id, p, o),
            artifactMarkdown: (id, content, o) => this.artifactMarkdown(id, content, o),
            artifactChart: (id, spec, o) => this.artifactChart(id, spec, o),
            runInfo: () => ({ id: this.id, resumedFrom: this.meta.supersedes }),
            argsValue: () => this.meta.args,
            worldRun: (cmd, args, o, phase, site, visitId) => this.worldRun(cmd, (args ?? []), o, phase, site, visitId),
            filesGlob: (pattern) => this.cachedRead(`f|glob|${pattern}`, `files.glob ${pattern}`, () => world.globFiles(this.meta.workspace, pattern), (result) => ({ k: "glob", key: `f|glob|${pattern}`, pattern, result: result })),
            filesRead: (file, o) => this.cachedRead(`f|read|${file}|${o?.maxBytes ?? "d"}`, `files.read ${file}`, () => world.readFileCapped(this.meta.workspace, file, o?.maxBytes), (result) => ({ k: "read", key: `f|read|${file}|${o?.maxBytes ?? "d"}`, file, result: result })),
            filesGrep: (pattern, glob, o) => this.cachedRead(`f|grep|${pattern}|${glob}|${o?.maxResults ?? "d"}`, `files.grep ${pattern}`, () => world.grepFiles(this.meta.workspace, pattern, glob, o?.maxResults), (result) => ({ k: "grep", key: `f|grep|${pattern}|${glob}|${o?.maxResults ?? "d"}`, pattern, glob, result: result })),
            filesGrepMatches: (pattern, glob, o) => this.inspect("files.grepMatches", [pattern, glob, o?.maxResults], () => world.grepMatches(this.meta.workspace, pattern, glob, o?.maxResults)),
            gitStatus: () => this.inspect("git.status", [], () => world.gitStatus(this.meta.workspace)),
            gitDiff: (base) => this.inspect("git.diff", [base], () => world.gitDiff(this.meta.workspace, base)),
            gitLog: (o) => this.inspect("git.log", [o?.limit], () => world.gitLog(this.meta.workspace, o?.limit)),
            gitChanged: (base) => this.cachedRead(`g|git|${base ?? ""}`, `git.changedFiles`, () => world.gitChangedFiles(this.meta.workspace, base), (result) => ({ k: "git", key: `g|git|${base ?? ""}`, base, result: result })),
        };
        // Code resumed by an abandoned promise must not use a newer execution's state.
        return Object.fromEntries(Object.entries(bridge).map(([name, call]) => [name, (...args) => {
                if (generation === this.execGeneration)
                    return call(...args);
            }]));
    }
    buildSandbox() {
        return realmContext(this.buildBridge());
    }
    rememberPatch(patch) {
        this.writerPatches.set(patch.agent, patch);
        this.meta.patches = [...this.writerPatches.values()].filter(item => item !== undefined);
        this.saveMeta();
    }
    makeAgent(name, opts, review) {
        let agentName;
        if (typeof name === "string" && name.length > 0) {
            if (this.agentNames.has(name)) {
                throw new Error(`duplicate subagent name "${name}": two subagents in one run may not share a name — name per item in a fan-out (agent(\`judge-${"item"}\`))`);
            }
            this.agentNames.add(name);
            agentName = name;
        }
        else {
            agentName = `@${++this.anonCounter}`;
            if (this.meta.isolation) {
                if (this.agentNames.has(agentName))
                    throw new Error("duplicate subagent name " + agentName);
                this.agentNames.add(agentName);
            }
        }
        let seq = 0;
        const declared = Array.isArray(opts?.writes) ? [...opts.writes] : opts?.writes;
        const writes = declared === undefined ? undefined : normalizeWrites(this.meta.workspace, declared);
        let prefix = review ? "integration-review" : opts?.readOnly ? "read-only" : "";
        if (writes)
            prefix = JSON.stringify([prefix, process.platform === "win32" ? writes.map(s => s.toLowerCase()).sort() : writes]);
        if (this.meta.isolation)
            prefix = JSON.stringify([prefix, this.meta.isolation, this.meta.baseHead]);
        const legacyCompatible = !prefix;
        let reuseLegacyPrefix = legacyCompatible;
        let reuseImportedPrefix = true;
        const turns = new Pool(1);
        let sessionId;
        const history = [];
        // a literal id or a ModelRef from model(key, table); undefined means the run default
        const rawModel = opts?.model;
        const modelId = typeof rawModel === "string"
            ? rawModel
            : rawModel && typeof rawModel === "object" && typeof rawModel.__wfModel === "string"
                ? rawModel.__wfModel
                : undefined;
        const askModel = () => modelId ?? this.meta.model ?? "";
        const generation = this.execGeneration;
        return {
            ask: (prompt, typeName, phaseName, visitId) => {
                if (generation !== this.execGeneration)
                    return Promise.resolve(undefined);
                const phase = phaseName ?? this.currentPhase;
                if (typeof prompt !== "string" || prompt.length === 0) {
                    return Promise.reject(new Error(`ask() needs a non-empty prompt`));
                }
                const contract = typeName === undefined ? undefined : this.compile?.resultSchemas[typeName];
                if (typeName && !contract)
                    return Promise.reject(new Error(`ask<${typeName}> has no compiled result contract.`));
                const rawReply = typeName === "string" || typeName === "unknown";
                const askSeq = ++seq;
                // Keep dispatch order even when a later writer replies first.
                if (this.meta.isolation && !opts?.readOnly && !this.writerPatches.has(agentName))
                    this.writerPatches.set(agentName, undefined);
                prefix = sha256(JSON.stringify([
                    prefix, prompt, opts?.system ?? "", modelId ?? "", typeName ?? "", contract?.digest ?? "",
                    ...(this.worldState ? [this.worldState] : []),
                ]));
                const keyForModel = (model) => `a2|${agentName}|${askSeq}|${sha256(JSON.stringify([prefix, model]))}`;
                const legacyKeyForModel = (model) => `a|${agentName}|${askSeq}|${sha256(JSON.stringify([prompt, opts?.system ?? "", model, typeName ?? ""]))}`;
                const key = keyForModel(askModel());
                const legacyKey = legacyKeyForModel(askModel());
                const importedModel = modelId ?? this.meta.resumeCompletedModel ?? askModel();
                const recorded = this.journal.get(key);
                const legacy = legacyCompatible ? this.journal.get(legacyKey) : undefined;
                const imported = this.meta.recomputeDefaultModel && modelId === undefined ? undefined
                    : this.lookup(key) ?? this.lookup(keyForModel(importedModel)) ??
                        (legacyCompatible && askSeq === 1 ? this.lookup(legacyKeyForModel(importedModel)) : undefined);
                const mightReplay = recorded?.k === "ask" || legacy?.k === "ask" || imported?.k === "ask";
                const activityId = askActivityId(legacy?.k === "ask" ? legacyKey : key);
                this.attributeToPhase("asks", phase);
                const queue = () => {
                    this.activity.queue({ id: activityId, agent: agentName, seq: askSeq, phase, visitId, model: askModel() || undefined });
                    this.notify();
                };
                if (!mightReplay)
                    queue();
                return this.facadeOp(`ask ${agentName}#${askSeq}`, (resolve, reject) => {
                    void turns
                        .run(async () => {
                        try {
                            if (generation !== this.execGeneration || this.stopped)
                                throw new Error("Run stopped before queued ask started.");
                            const cached = recorded ?? (reuseLegacyPrefix ? legacy : undefined) ?? (reuseImportedPrefix ? imported : undefined);
                            if (cached?.k === "ask") {
                                if (this.meta.isolation && !opts?.readOnly) {
                                    if (!cached.patch || cached.patch.baseHead !== this.meta.baseHead || cached.patch.agent !== agentName) {
                                        throw new Error("Missing or incompatible isolated writer patch.");
                                    }
                                    readPatch(this.dir, cached.patch);
                                    if (!fs.existsSync(writerPath(this.dir, agentName)))
                                        this.rememberPatch(cached.patch);
                                }
                                const mismatch = contract ? validateResult(cached.result, contract.schema) : undefined;
                                if (mismatch)
                                    throw new Error(`recorded result for ask<${typeName}> does not match the contract: ${mismatch}`);
                                this.replayedAsks++;
                                reuseLegacyPrefix = reuseLegacyPrefix && cached.key === legacyKey;
                                // Codex resumes the latest turn, which can include a discarded branch.
                                history.push({ prompt: cached.prompt, result: cached.result, clarification: cached.escalated?.answer });
                                this.activity.savedResult({ id: activityId, agent: agentName, seq: askSeq, phase, visitId, model: cached.model, tokens: cached.tokens, cachedTokens: cached.cachedTokens }, cached.result);
                                resolve(await this.replayValue(cached, () => cached.result));
                                this.notify();
                                return;
                            }
                            if (legacy?.k === "ask") {
                                throw new Error(`recorded reply for ${agentName}#${askSeq} predates transcript fingerprints and its prefix no longer matches.`);
                            }
                            const reopened = this.previousQuestion(key) ?? (reuseLegacyPrefix ? this.previousQuestion(legacyKey) : undefined);
                            reuseLegacyPrefix = false;
                            reuseImportedPrefix = false;
                            if (mightReplay)
                                queue();
                            // Re-park an unanswered escalation instead of paying for another dispatch.
                            const send = (task) => {
                                const context = !sessionId && history.length
                                    ? "\n\nEarlier completed turns (context only): " + JSON.stringify(history)
                                    : "";
                                return this.dispatchAsk(generation, agentName, task + context, rawReply ? undefined : typeName, { system: opts?.system, model: askModel(), readOnly: opts?.readOnly, writes, declared, reviewCwd: review?.cwd }, sessionId, activityId, key, visitId, phase);
                            };
                            let escalated;
                            let result;
                            let tokens;
                            let cachedTokens;
                            let pending = reopened;
                            let write;
                            let task = prompt;
                            let corrections = 0;
                            for (;;) {
                                if (pending) {
                                    const { question, evidence } = pending;
                                    this.activity.transition(activityId, "waiting_question", "waiting for an answer", { pid: undefined });
                                    const answer = pending.answer ?? await this.parkQuestion(pending, pending === reopened);
                                    escalated = { question, evidence, answer };
                                    if (!contract || rawReply) {
                                        result = answer;
                                        break;
                                    }
                                    task = "Finish the original task using the owner's clarification. " + JSON.stringify({ prompt, question, answer });
                                    this.activity.transition(activityId, "retrying", "continuing with clarification");
                                    pending = undefined;
                                }
                                const reply = await send(task);
                                if (generation !== this.execGeneration || this.stopped) {
                                    resolve(reply.text);
                                    return;
                                }
                                write = reply.write;
                                sessionId = reply.sessionId ?? sessionId;
                                if (reply.tokens !== undefined)
                                    tokens = (tokens ?? 0) + reply.tokens;
                                if (reply.cachedTokens !== undefined)
                                    cachedTokens = (cachedTokens ?? 0) + reply.cachedTokens;
                                const esc = review ? undefined : parseEscalation(reply.text);
                                if (esc) {
                                    pending = this.openQuestion(key, agentName, esc, write);
                                    write = undefined;
                                    continue;
                                }
                                result = contract && !rawReply ? extractJson(reply.text) : reply.text;
                                if (!contract)
                                    break;
                                const error = result === undefined ? "$: expected valid JSON" : validateResult(result, contract.schema);
                                if (error === undefined)
                                    break;
                                if (write)
                                    this.journal.append({ k: "ask_finished", key, ...write, needsCorrection: true });
                                if (corrections++)
                                    throw new Error(`subagent "${agentName}" (ask #${askSeq}) never produced JSON matching type ${typeName}: ${error}; last reply: ${truncate(reply.text, 800)}`);
                                this.activity.transition(activityId, "retrying", "retry: invalid typed response");
                                this.notify();
                                task = `Task (again): ${task.slice(0, 400)}\n\nYour previous reply failed validation: ${truncate(error, 200)}. Reply again with ONLY the JSON for the required type, no prose, no fences.`;
                            }
                            if (generation !== this.execGeneration || this.stopped) {
                                resolve(result);
                                return;
                            }
                            this.journal.append({
                                k: "ask", key, ...write, phase, visitId, agent: agentName, seq: askSeq, prompt, typeName,
                                model: askModel() || undefined, result, sessionId,
                                patch: this.writerPatches.get(agentName),
                                reviewDigest: review?.digest,
                                tokens, cachedTokens, escalated,
                            });
                            this.activity.complete(activityId, result);
                            this.notify();
                            this.live(`ask ${agentName}#${askSeq} settled${tokens ? ` (${tokens} tokens${cachedTokens ? `, ${cachedTokens} cached` : ""})` : ""}`);
                            this.enforceBudget();
                            resolve(result);
                        }
                        catch (err) {
                            if (generation === this.execGeneration) {
                                this.activity.transition(activityId, this.stopped ? "stopped" : "errored", "ask failed", { error: truncate(errLike(err).message, 1000) });
                                this.notify();
                            }
                            reject(errLike(err));
                        }
                    })
                        .catch(() => undefined);
                }, phase);
            },
        };
    }
    async dispatchAsk(generation, agent, prompt, typeName, opts, sessionId, activityId, key, visitId, phase) {
        let retries = 0;
        const sandbox = opts?.readOnly ? "read-only" : this.meta.sandbox;
        const execute = async (runtime, start) => {
            const current = () => this.executing && !this.stopped && generation === this.execGeneration;
            this.checkDispatch(generation);
            this.activity.transition(activityId, "starting", "starting Codex");
            this.notify();
            const attempt = async () => {
                if (this.quotaCheck)
                    await this.quotaCheck;
                this.checkDispatch(generation);
                const cap = this.meta.maxTokens;
                if (cap !== undefined) {
                    const spent = this.spentTokens();
                    if (spent >= cap) {
                        const reason = `budget_exceeded (${spent}/${cap} tokens)`;
                        this.stop(reason);
                        throw new Error(reason);
                    }
                }
                if (opts?.writes && JSON.stringify(normalizeWrites(this.meta.workspace, opts.declared)) !== JSON.stringify(opts.writes)) {
                    throw new Error("An agent writes path changed while queued. Review the project links before retrying.");
                }
                start?.();
                const baseHead = this.meta.isolation && sandbox === "workspace-write" ? assertCleanBase(this.meta.workspace, this.meta.baseHead) : undefined;
                const writer = baseHead && writerCheckout(this.dir, this.meta.workspace, agent, baseHead, this.writerPatches.get(agent));
                if (writer && opts?.writes && JSON.stringify(normalizeWrites(writer, opts.declared)) !== JSON.stringify(opts.writes)) {
                    throw new Error("An agent writes path differs in the isolated checkout. Review the project links before retrying.");
                }
                const isolatedWrites = writer ? opts?.writes ?? ["."] : undefined;
                const attemptId = this.activity.beginAttempt(activityId, runtime.version);
                const identity = { askId: activityId, attempt: attemptId, executionId: this.executionId, visitId };
                const write = sandbox === "read-only" ? undefined : identity;
                if (write)
                    this.journal.append({ k: "ask_started", key, ...write });
                let launched = false;
                const res = await codexAsk({
                    runtime,
                    cwd: writer ?? opts?.reviewCwd ?? this.meta.workspace,
                    integrationReview: !!opts?.reviewCwd,
                    isolatedWrites,
                    prompt,
                    system: opts?.system,
                    model: opts?.model ?? this.meta.model,
                    sandbox,
                    typeText: typeName ? this.compile?.typeText[typeName] : undefined,
                    resumeSessionId: sessionId,
                    onEvent: (event) => {
                        if (!current())
                            return;
                        if (event.kind === "usage") {
                            this.journal.append({ k: "usage", ...identity, phase: phase || undefined, model: opts?.model || undefined, tokens: event.tokens, cachedTokens: event.cachedTokens });
                        }
                        this.activity.observe(activityId, attemptId, event);
                        if (event.kind === "warning")
                            this.recordWarning(event.text);
                        this.events.emit("activity");
                    },
                }, (child) => {
                    launched = child.pid !== undefined;
                    if (!current()) {
                        killProcessTree(child);
                        return;
                    }
                    this.trackChild(child);
                    child.once("spawn", () => {
                        if (!current()) {
                            killProcessTree(child);
                            return;
                        }
                        this.activity.transition(activityId, "running", "Codex process started", { pid: child.pid, cliVersion: runtime.version });
                        this.notify();
                    });
                    child.once("close", () => {
                        if (current()) {
                            this.activity.processExited(activityId, attemptId);
                            this.notify();
                        }
                    });
                }).catch((error) => {
                    // A failed CLI can have written files even when its event stream showed no effects.
                    if (write && current() && !launched) {
                        this.journal.append({ k: "ask_finished", key, ...write });
                    }
                    throw error;
                });
                if (current())
                    for (const w of res.warnings)
                        this.recordWarning(w);
                if (current() && writer && isolatedWrites && baseHead) {
                    assertWriter(writer, baseHead);
                    this.rememberPatch(collectPatch(this.dir, writer, agent, baseHead, isolatedWrites));
                }
                return { ...res, write };
            };
            for (;; retries++) {
                try {
                    return await attempt();
                }
                catch (error) {
                    const failure = error instanceof ModelTurnError ? error.failure : undefined;
                    const stalled = isAskTimeout(error);
                    const retryable = stalled || failure?.category === "transient";
                    if (retries === 0 && retryable && current() && sandbox === "read-only") {
                        const reason = stalled ? "Codex turn timed out" : "transient model connection";
                        this.live(`ask ${agent}: ${reason}; retrying once`);
                        this.activity.transition(activityId, "retrying", `retry: ${reason}`, { pid: undefined });
                        this.notify();
                        continue;
                    }
                    if (failure && current()) {
                        let quotaResume;
                        if (failure.category === "quota" && /^You['’]ve hit your usage limit\.(?:\s|$)/.test(failure.message) &&
                            this.canAutoResumeQuota()) {
                            this.quotaCheck ??= readCodexQuota(runtime, this.meta.workspace, child => this.trackChild(child));
                            const quota = await this.quotaCheck;
                            if (!current())
                                throw error;
                            if (quota?.accountHash && quota.resetAt !== undefined && quota.usageAllowed !== true && this.canAutoResumeQuota()) {
                                quotaResume = { at: quota.resetAt + 60_000, accountHash: quota.accountHash };
                            }
                        }
                        this.meta.modelFailure = failure;
                        this.error = { name: "ModelTurnError", message: failure.message };
                        this.withOwnership(() => this.stopOwned(`model_${failure.category}`, quotaResume));
                    }
                    throw error;
                }
            }
        };
        return this.dispatch(generation, async () => {
            const runtime = await this.prepareRuntime();
            this.checkDispatch(generation);
            const slots = (signal, start) => {
                const launch = () => {
                    this.checkDispatch(generation);
                    return this.sharedAskPool.run(() => execute(runtime, start), signal);
                };
                return this.askPool.run(() => {
                    this.checkDispatch(generation);
                    return this.modelSlots?.run(opts?.model || this.meta.model || "(default)", launch, signal) ?? launch();
                }, signal);
            };
            return sandbox === "read-only" || this.meta.isolation ? slots(this.readerSlots.signal) : this.scheduleWrite(opts?.writes, phase, visitId, slots);
        });
    }
    prepareRuntime() {
        if (!this.runtimePromise) {
            const generation = this.execGeneration;
            this.runtimePromise = prepareCodexRuntime({ cwd: this.meta.workspace }).then((runtime) => {
                if (generation === this.execGeneration && this.executing) {
                    this.meta.codexRuntime = runtime;
                    this.journal.append({ k: "runtime", runtime });
                    this.saveMeta();
                    this.live(`Codex CLI ${runtime.version} via ${runtime.source}: ${runtime.launcher}`);
                    this.notify();
                }
                return runtime;
            });
        }
        return this.runtimePromise;
    }
    /** Advisory problems codex reported in its event stream (config noise and the like). */
    recordWarning(message) {
        if (this.warnings.has(message))
            return;
        this.warnings.add(message);
        this.journal.append({ k: "warning", message });
        this.live(`warning: ${truncate(message, 300)}`);
        this.notify();
    }
    /** Total tokens spent on asks so far (input+output, cached counted at full price). */
    spentTokens() {
        return this.observedUsage().tokens;
    }
    progress({ agents, agentsDiscarded } = this.activity.snapshot(this.isLive()), usage = this.spentTokens()) {
        return {
            total: agents.length + agentsDiscarded,
            done: agentsDiscarded ? undefined : agents.filter(a => a.state === "completed").length,
            failed: agentsDiscarded ? undefined : agents.filter(a => a.state === "errored").length,
            usage,
        };
    }
    observedUsage() {
        const attempts = new Map();
        const answers = new Map();
        const trackedAsks = new Set();
        const journal = this.journal.all();
        for (const entry of journal)
            if (entry.k === "ask")
                answers.set(askActivityId(entry.key), entry);
        for (const entry of journal) {
            if (entry.k !== "usage")
                continue;
            trackedAsks.add(entry.askId);
            const key = attemptKey(entry);
            const answer = answers.get(entry.askId);
            const row = attempts.get(key) ?? {
                phase: entry.phase ?? answer?.phase, model: entry.model ?? answer?.model, visitId: entry.visitId,
            };
            mergeUsage(row, entry);
            attempts.set(key, row);
        }
        // Older runs may have only the settled answer's usage.
        for (const [id, entry] of answers) {
            if (trackedAsks.has(id))
                continue;
            const row = { phase: entry.phase, visitId: entry.visitId, model: entry.model };
            mergeUsage(row, entry);
            attempts.set(id, row);
        }
        const total = { tokens: 0, cachedTokens: 0 };
        for (const entry of attempts.values()) {
            total.tokens += entry.tokens ?? 0;
            total.cachedTokens += entry.cachedTokens ?? 0;
        }
        return { ...total, attempts };
    }
    /** Stop the run when the declared token budget is exhausted; an amend that raises the cap resumes it. */
    enforceBudget() {
        const cap = this.meta.maxTokens;
        if (cap === undefined || !this.executing)
            return;
        const spent = this.spentTokens();
        if (spent <= cap)
            return;
        this.live(`budget exceeded: ${spent} tokens spent of the ${cap} cap — stopping the run`);
        this.stop(`budget_exceeded (${spent}/${cap} tokens)`);
    }
    /** Attribute a dispatched ask/world.run to the phase marker seen last (approximate timeline). */
    attributeToPhase(kind, phase = this.currentPhase) {
        if (!phase)
            return;
        const stats = this.phaseStats.get(phase) ?? { asks: 0, worldRuns: 0 };
        stats[kind]++;
        this.phaseStats.set(phase, stats);
    }
    openQuestion(key, agent, esc, write) {
        const id = `dwfq-${newId("q")}`;
        this.questionSeq++;
        const question = { id, agent, key, ...esc };
        this.journal.append({ k: "question", ...question, ...write });
        return question;
    }
    previousQuestion(key) {
        let found;
        for (const entry of this.journal.all()) {
            if (entry.k === "question" && entry.key === key)
                found = { id: entry.id, agent: entry.agent, question: entry.question, evidence: entry.evidence, key };
            if (entry.k === "question_answer" && found?.id === entry.id)
                found.answer = entry.answer;
        }
        return found;
    }
    parkQuestion(q, reopened) {
        const deferred = new Deferred();
        this.questionsPending.set(q.id, { ...q, deferred });
        this.live(`question ${q.id} ${reopened ? "re-parked after restart" : `from ${q.agent}`}: ${truncate(q.question, 300)}`);
        this.notify();
        return deferred.promise;
    }
    /** One human-readable line in <run>/live.log — the tail -f channel for a running workflow. */
    live(line) {
        try {
            const stamp = new Date().toISOString().slice(11, 19);
            fs.appendFileSync(path.join(this.dir, "live.log"), `[${stamp}] ${line}\n`, "utf8");
        }
        catch {
            // the live log is best-effort; a run never fails because narration could not be written
        }
    }
    makeHole(name, prompt, bindings) {
        const id = `hole#${shortHash(name)}`;
        const context = this.executionContext;
        const fillBody = this.liveFillBodies.get(id);
        if (context && bindings && fillBody)
            return Promise.resolve(this.compileHoleBody(fillBody, context, bindings));
        const seenOpen = this.journal.all().some((e) => e.k === "hole_open" && e.id === id);
        const seenFilled = this.journal.all().some((e) => e.k === "hole_filled" && e.id === id);
        if (!seenOpen || seenFilled) {
            this.journal.append({ k: "hole_open", id, name, prompt });
            this.live(`waiting at hole "${name}": ${truncate(prompt, 300)}`);
        }
        if (!this.holesPending.has(id)) {
            this.holesPending.set(id, { id, name, prompt });
        }
        const resume = new Deferred();
        const parked = this.liveHoles.get(id) ?? [];
        parked.push({ bindings, resume });
        this.liveHoles.set(id, parked);
        this.notify();
        this.scheduleSettlementCheck();
        return resume.promise;
    }
    makeChannel(name) {
        const channel = {
            name,
            closed: false,
            queue: [],
            waiters: [],
            send: (item) => {
                if (channel.closed)
                    return `send() on closed channel "${name}"`;
                const waiter = channel.waiters.shift();
                if (waiter)
                    waiter.resolve({ value: item, done: false });
                else if (channel.queue.length < CHANNEL_BUFFER_LIMIT)
                    channel.queue.push(item);
                else
                    return `channel "${name}" exceeded its buffer limit of ${CHANNEL_BUFFER_LIMIT} items; consume before sending more`;
                return undefined;
            },
            close: () => {
                if (channel.closed)
                    return;
                channel.closed = true;
                for (const w of channel.waiters)
                    w.resolve({ value: undefined, done: true });
                channel.waiters = [];
            },
            next: () => {
                if (channel.queue.length > 0) {
                    return Promise.resolve({ value: channel.queue.shift(), done: false });
                }
                if (channel.closed)
                    return Promise.resolve({ value: undefined, done: true });
                const deferred = new Deferred();
                channel.waiters.push(deferred);
                this.scheduleSettlementCheck();
                return deferred.promise;
            },
        };
        this.channels.add(channel);
        return channel;
    }
    worldRun(cmd, args, o, phaseName, site, visitId) {
        if (this.meta.worldCommands === "deny" || !this.compile?.commands.includes(cmd)) {
            return Promise.reject(new Error("External command execution is denied for this command."));
        }
        const phase = phaseName ?? this.currentPhase;
        const cwd = o?.cwd ?? ".";
        const options = world.effectiveRunOptions(o);
        const inputHash = sha256(JSON.stringify([cmd, args, cwd, options]));
        const callSite = site ?? `dynamic-${inputHash}.1.1`;
        const occurrence = (this.worldOccurrences.get(callSite) ?? 0) + 1;
        this.worldOccurrences.set(callSite, occurrence);
        const key = `w3|${callSite}|${occurrence}`;
        const recorded = this.journal.get(key);
        const cached = recorded ?? this.lookup(key);
        if (cached?.k === "run_started") {
            return Promise.reject(new Error(`world.run("${cmd}", …) was started but its outcome is unknown. Verify its effects before starting a new run.`));
        }
        if (cached?.k === "run" && cached.inputHash === inputHash) {
            return this.replayValue(cached, () => {
                const r = cached.result;
                this.noteWorldState(inputHash, r?.exitCode);
                if (r && r.__error)
                    throw new world.WorldError(r.__error.code, r.__error.message);
                return r;
            });
        }
        if (recorded?.k === "run") {
            return Promise.reject(new Error(`world.run("${cmd}", …) has changed inputs for a recorded occurrence. Amend the workflow to run the changed command.`));
        }
        if (!cached && occurrence === 1 && site) {
            const [group, count] = site.split(".");
            const otherCount = (candidate) => candidate.startsWith(`w3|${group}.`) && !candidate.startsWith(`w3|${group}.${count}.`);
            if (this.journal.all().some((entry) => "key" in entry && entry.key && otherCount(entry.key)) ||
                [...(this.importedCache?.keys() ?? [])].some(otherCount)) {
                return Promise.reject(new Error(`world.run("${cmd}", …) recorded call sites are ambiguous after editing. Give the calls distinct bindings or verify the effects before starting a new run.`));
            }
        }
        if (this.lookup(`w2|${inputHash}`)?.k === "run") {
            return Promise.reject(new Error(`world.run("${cmd}", …) was recorded without occurrence metadata. Verify its effects before starting a new run.`));
        }
        const legacy = this.lookup(`w|${cmd}|${sha256(JSON.stringify(args))}|${cwd}`);
        if (legacy?.k === "run") {
            return Promise.reject(new world.WorldError("LegacyReplayOptions", `world.run("${cmd}", …) was recorded without its original timeout and output settings. Start a new run to execute it with the requested options.`));
        }
        this.attributeToPhase("worldRuns", phase);
        const generation = this.execGeneration;
        return this.facadeOp(`world.run ${cmd}`, (resolve, reject) => {
            void this.dispatch(generation, () => this.scheduleWrite(undefined, phase, visitId, (_, start) => {
                this.checkDispatch(generation);
                start();
                const commandCwd = world.resolveWorkspaceCwd(this.meta.workspace, cwd);
                this.journal.append({ k: "run_started", key, inputHash, visitId, cmd, args });
                return world.runCommand(commandCwd, cmd, args, options, child => this.trackChild(child));
            }))
                .then((result) => {
                if (generation !== this.execGeneration || this.stopped) {
                    resolve(result);
                    return;
                }
                this.journal.append({ k: "run", key, inputHash, phase, visitId, cmd, args, result });
                this.noteWorldState(inputHash, result.exitCode);
                this.live(`world.run ${cmd} ${args.join(" ").slice(0, 80)} → exit ${result.exitCode}`);
                resolve(result);
            })
                .catch((err) => {
                if (generation === this.execGeneration && !this.stopped && err instanceof world.WorldError && this.journal.get(key)?.k === "run_started") {
                    this.journal.append({
                        k: "run",
                        key,
                        inputHash,
                        phase,
                        visitId,
                        cmd,
                        args,
                        result: { exitCode: -1, stdout: "", stderr: "", __error: { code: err.code, message: err.message } },
                    });
                    this.noteWorldState(inputHash, -1);
                }
                reject(err);
            });
        }, phase);
    }
    noteWorldState(inputHash, exitCode) {
        this.worldState = sha256(JSON.stringify([this.worldState, inputHash, exitCode]));
    }
    inspect(label, args, compute) {
        const key = `inspect|${sha256(JSON.stringify([label, args]))}`;
        return this.cachedRead(key, label, compute, (result) => ({ k: "inspection", key, result }));
    }
    cachedRead(key, label, compute, toEntry) {
        const recordedKey = this.worldState ? key + "|world:" + this.worldState : key;
        const cached = this.lookup(recordedKey);
        if (cached) {
            const r = cached.result;
            return this.replayValue(cached, () => {
                if (r && typeof r === "object" && r.__error)
                    throw new world.WorldError(r.__error.code, r.__error.message);
                return cached.result;
            });
        }
        const generation = this.execGeneration;
        return this.facadeOp(label, (resolve, reject) => {
            try {
                const result = compute();
                if (generation === this.execGeneration)
                    this.journal.append({ ...toEntry(result), key: recordedKey });
                resolve(result);
            }
            catch (err) {
                const we = err;
                if (we && typeof we === "object" && "code" in we && generation === this.execGeneration) {
                    this.journal.append({ ...toEntry({ __error: { code: we.code, message: we.message } }), key: recordedKey });
                }
                reject(err);
            }
        });
    }
    facadeOp(label, run, phase) {
        const opId = ++this.opSeq;
        if (!this.executing || this.stopped) {
            return Promise.reject(new Error(`the run is no longer executing; ${label} was refused`));
        }
        this.pendingOps.set(opId, { label, phase });
        this.notify();
        const generation = this.execGeneration;
        const settled = () => {
            if (generation !== this.execGeneration)
                return;
            this.pendingOps.delete(opId);
            this.notify();
            this.scheduleSettlementCheck();
        };
        const promise = new Promise((resolve, reject) => {
            run((v) => {
                resolve(v);
                settled();
            }, (e) => {
                reject(e);
                settled();
            });
        });
        // An abandoned facade op is reported through pendingOps (UnawaitedWork), never as a
        // host-level unhandledRejection that could be misattributed to another live run.
        promise.catch(() => undefined);
        return promise;
    }
    /**
     * A consumer parked on an empty open channel can never settle the script by itself,
     * and a run parked at holes must surface as waiting_holes. After every facade settle,
     * hole park and channel park, look one macrotask later (so a producer's synchronous
     * send lands first) at what is still alive.
     */
    scheduleSettlementCheck() {
        setImmediate(() => {
            if (!this.executing || this.stopped || this.settled || !this.mainPending)
                return;
            if (this.pendingOps.size > 0 || this.questionsPending.size > 0)
                return;
            if (this.holesPending.size > 0) {
                // Filling a hole can wake a producer that a channel consumer is waiting for.
                this.finish("waiting_holes");
                return;
            }
            const stuck = [...this.channels.values()].find((c) => !c.closed && c.waiters.length > 0 && c.queue.length === 0);
            if (stuck) {
                this.failRun({
                    name: "ChannelDeadlock",
                    message: `channel "${stuck.name}" has a consumer waiting but nobody can send any more: close the channel in the producing stage's finally`,
                });
            }
        });
    }
    artifactFile(id, p, o) {
        return this.facadeOp(`artifact.file ${id}`, (resolve, reject) => {
            try {
                const resolved = world.resolveInside(this.meta.workspace, p);
                if (!fs.existsSync(resolved)) {
                    reject(new Error(`artifact.file("${id}", "${p}"): the file does not exist yet — hand the gap to a subagent and publish again`));
                    return;
                }
                this.recordArtifact({ k: "artifact", id, kind: "file", path: p, title: o?.title, description: o?.description, primary: o?.primary, version: 0 });
                resolve();
            }
            catch (err) {
                reject(errLike(err));
            }
        });
    }
    artifactMarkdown(id, content, o) {
        return this.facadeOp(`artifact.markdown ${id}`, (resolve, reject) => {
            try {
                const version = Number(this.artifacts.find((a) => a.id === id)?.version ?? 0) + 1;
                const file = path.join(this.dir, "artifacts", version > 1 ? `${id}.v${version}.md` : `${id}.md`);
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, content, "utf8");
                this.recordArtifact({ k: "artifact", id, kind: "markdown", path: file, title: o?.title, description: o?.description, primary: o?.primary, version });
                resolve();
            }
            catch (err) {
                reject(errLike(err));
            }
        });
    }
    artifactChart(id, spec, options) {
        return this.facadeOp(`artifact.chart ${id}`, (resolve, reject) => {
            try {
                const changed = this.dashboards.define(id, spec, options);
                const previous = this.artifacts.find((a) => a.id === id && a.kind === "chart");
                if (!changed && previous) {
                    resolve();
                    return;
                }
                const version = Number(previous?.version ?? 0) + 1;
                const file = path.join(this.dir, "artifacts", version > 1 ? `${id}.v${version}.md` : `${id}.md`);
                fs.mkdirSync(path.dirname(file), { recursive: true });
                const chart = this.dashboards.snapshots().find((d) => d.id === id);
                fs.writeFileSync(file, renderChart(chart), "utf8");
                this.journal.append({ k: "chart", id, spec, options });
                this.recordArtifact({ k: "artifact", id, kind: "chart", path: file, title: chart.title, description: options?.description, primary: options?.primary, version });
                resolve();
            }
            catch (err) {
                reject(errLike(err));
            }
        });
    }
    recordReport(item, tag, site = "", visitId) {
        const occurrence = this.reportCounts.get(site) ?? 0;
        this.reportCounts.set(site, occurrence + 1);
        const id = site ? `${site}:${occurrence}` : newId("report");
        if (this.reportIds.has(id))
            return;
        const encoded = JSON.stringify(item);
        const value = encoded === undefined ? undefined : JSON.parse(encoded);
        this.journal.append({ k: "report", id, visitId, item: value, tag });
        this.reportIds.add(id);
        this.reports.push({ item: value, tag });
        if (this.reports.length > 2000)
            this.reports.splice(0, this.reports.length - 2000);
        for (const chartId of this.dashboards.report(id, value, tag))
            this.refreshChart(chartId);
        this.live(`report${tag ? ` (${tag})` : ""}: ${truncate(stringify(value), 300)}`);
        this.notify();
    }
    refreshChart(id) {
        const artifact = this.artifacts.find((a) => a.id === id && a.kind === "chart");
        const chart = this.dashboards.snapshots().find((d) => d.id === id);
        if (!artifact || !chart)
            return;
        const version = Number(artifact.version);
        const file = path.join(this.dir, "artifacts", version > 1 ? `${id}.v${version}.md` : `${id}.md`);
        try {
            fs.writeFileSync(file, renderChart(chart), "utf8");
        }
        catch (err) {
            this.recordWarning(`Could not update chart ${id}: ${errLike(err).message}`);
        }
    }
    recordArtifact(entry) {
        const prev = this.artifacts.filter((a) => a.id === entry.id);
        const version = entry.version || (Number(prev[0]?.version ?? 0) + 1);
        const recorded = { ...entry, version };
        this.journal.append(recorded);
        this.artifacts = this.artifacts.filter((a) => a.id !== entry.id);
        this.artifacts.push(recorded);
        this.notify();
    }
    // -------------------------------------------------------------------- state
    lookup(key) {
        return this.journal.get(key) ?? (this.importedCache ??= Journal.loadImportedCache(this.dir)).get(key);
    }
    replayValue(entry, decode) {
        return this.facadeOp(`replay ${entry.k}`, (resolve, reject) => {
            this.importedReplayOrder ??= new Map([...(this.importedCache?.keys() ?? [])].map((key, index) => [key, index]));
            const localRank = this.journal.order(entry.key);
            const rank = localRank !== undefined
                ? this.importedReplayOrder.size + localRank
                : this.importedReplayOrder.get(entry.key) ?? Number.MAX_SAFE_INTEGER;
            this.replayQueue.push({
                rank,
                deliver: () => { try {
                    resolve(decode());
                }
                catch (error) {
                    reject(error);
                } },
            });
            if (this.replayQueue.length === 1)
                this.deliverReplay();
        });
    }
    deliverReplay() {
        setImmediate(() => {
            this.replayQueue.sort((a, b) => a.rank - b.rank);
            this.replayQueue.shift()?.deliver();
            // Let the settled promise enqueue its dependent cached operations before picking the next result.
            if (this.replayQueue.length > 0)
                this.deliverReplay();
        });
    }
    killChildren() {
        for (const child of this.children) {
            killProcessTree(child);
        }
        this.children.clear();
    }
    setStatus(status, detail) {
        this.meta.status = status;
        delete this.meta.quotaResumeAt;
        delete this.meta.quotaResumeContext;
        this.saveMeta();
        this.journal.append({ k: "status", status, detail });
        this.live(`status: ${status}`);
        this.notify();
    }
    saveMeta() {
        this.assertWritable();
        const serializedMeta = JSON.stringify(this.meta, null, 2);
        writeFileAtomic(path.join(this.dir, "meta.json"), serializedMeta);
        this.serializedMeta = serializedMeta;
    }
    notify() {
        this.events.emit("change");
    }
    /** Rebuild the live view (holes, questions, logs, reports, artifacts) from the journal. */
    rebuildLiveView() {
        this.logTail = [];
        this.reports = [];
        this.artifacts = [];
        const filled = new Set();
        let pendingFill;
        const { agents, agentsDiscarded } = this.activity.snapshot(false);
        const legacyActivity = agents.length === 0 && agentsDiscarded === 0;
        for (const [index, e] of this.journal.all().entries()) {
            if (e.k === "hole_fill_started")
                pendingFill = e;
            else if (e.k === "hole_filled") {
                filled.add(e.id);
                this.holesPending.delete(e.id);
                if (pendingFill?.id === e.id) {
                    this.meta.scriptDigest = pendingFill.afterDigest;
                    pendingFill = undefined;
                }
            }
            else if (e.k === "hole_open" && !filled.has(e.id)) {
                this.holesPending.set(e.id, { id: e.id, name: e.name, prompt: e.prompt });
            }
            else if (e.k === "outcome") {
                this.result = e.result;
                this.error = e.error;
            }
            else if (e.k === "log") {
                this.logTail.push(e.line);
            }
            else if (e.k === "report") {
                const id = e.id ?? `legacy:${index}`;
                this.reportIds.add(id);
                this.reports.push({ item: e.item, tag: e.tag });
                this.dashboards.report(id, e.item, e.tag);
            }
            else if (e.k === "chart") {
                this.dashboards.define(e.id, e.spec, e.options);
            }
            else if (e.k === "artifact") {
                this.artifacts = this.artifacts.filter((a) => a.id !== e.id);
                this.artifacts.push({ id: e.id, kind: e.kind, path: e.path, title: e.title, description: e.description, primary: e.primary, version: e.version });
            }
            else if (e.k === "phase") {
                this.phaseNames.add(e.name);
            }
            else if (e.k === "warning") {
                this.warnings.add(e.message);
            }
            else if ((e.k === "ask" || e.k === "run") && e.phase) {
                this.attributeToPhase(e.k === "ask" ? "asks" : "worldRuns", e.phase);
            }
            if (e.k === "ask" && legacyActivity)
                this.activity.savedResult({ id: askActivityId(e.key), agent: e.agent, seq: e.seq, phase: e.phase, visitId: e.visitId, model: e.model, tokens: e.tokens, cachedTokens: e.cachedTokens }, e.result);
        }
        if (pendingFill) {
            try {
                const digest = sha256(fs.readFileSync(this.meta.scriptPath, "utf8"));
                if (digest === pendingFill.afterDigest) {
                    this.meta.scriptDigest = digest;
                    for (const [id, hole] of this.holesPending) {
                        if (hole.name === pendingFill.name)
                            this.holesPending.delete(id);
                    }
                }
                else if (digest !== pendingFill.beforeDigest) {
                    this.warnings.add("The script no longer matches either version of an interrupted hole fill. Review it before resuming.");
                }
            }
            catch {
                this.warnings.add("Could not verify the script of an interrupted hole fill.");
            }
        }
    }
    graphSnapshot() {
        const source = fs.readFileSync(this.meta.scriptPath, "utf8");
        if (!this.graphCache || this.graphSource !== source) {
            this.graphSource = source;
            this.graphCache = analyzePhases(source).graph;
        }
        const active = new Set([...this.pendingOps.values()].map((op) => op.phase));
        const waiting = new Set([...this.holesPending.values()].map((h) => h.name));
        return {
            ...this.graphCache,
            nodes: this.graphCache.nodes.map((n) => ({
                ...n,
                writeWaits: this.writeQueue.waits(this, n.id),
                state: waiting.has(n.id) ? "waiting" : active.has(n.id) ? (this.stopped ? "stopped" : "active") : this.phaseNames.has(n.id) ? "settled" : "pending",
                ...(this.phaseStats.get(n.id) ?? { asks: 0, worldRuns: 0 }),
            })),
        };
    }
    visibleQuestions(entries) {
        if (this.isLive() || this.meta.status !== "running")
            return this.questionsPending.values();
        // A session observing an active run reads the questions and answers already in its journal.
        const pending = new Map();
        for (const entry of entries) {
            if (entry.k === "question")
                pending.set(entry.id, entry);
            else if (entry.k === "question_answer")
                pending.delete(entry.id);
        }
        return pending.values();
    }
    snapshot() {
        const entries = this.journal.all();
        const execution = executionState(this.dir, this.meta.status, this.isLive(), this.readOnly);
        const writeWarning = execution === "local" || execution === "other_session" ? undefined : this.writeWarning();
        const latestStart = entries.findLastIndex((entry) => entry.k === "status" && entry.status === "running");
        const traces = new Map();
        for (const e of entries)
            if (e.k === "trace") {
                const trace = traces.get(e.visitId) ?? {};
                if (e.branchId)
                    trace.branchId = e.branchId;
                if (e.exitReason)
                    trace.exitReason = e.exitReason;
                traces.set(e.visitId, trace);
            }
        const askEntries = entries.filter((e) => e.k === "ask");
        const { tokens, cachedTokens, attempts } = this.observedUsage();
        const usageBreakdown = {
            tokens, cachedTokens, byPhase: usageBy(attempts.values(), "phase"),
            byVisit: usageBy(attempts.values(), "visitId"), byModel: usageBy(attempts.values(), "model"),
        };
        const monitor = this.activity.snapshot(this.executing && !this.settled);
        // A crash can leave activity.json behind the last usage record.
        for (const row of monitor.attempts) {
            const usage = attempts.get(attemptKey(row));
            if (usage) {
                row.tokens = usage.tokens;
                row.cachedTokens = usage.cachedTokens;
            }
        }
        // per-subagent cost breakdown, in dispatch order
        const agents = new Map();
        for (const e of askEntries) {
            if (e.k !== "ask")
                continue;
            const a = agents.get(e.agent) ?? { name: e.agent, asks: 0, tokens: 0, cachedTokens: 0 };
            a.asks++;
            a.tokens += e.tokens ?? 0;
            a.cachedTokens += e.cachedTokens ?? 0;
            if (e.model)
                a.model = e.model;
            agents.set(e.agent, a);
        }
        return {
            id: this.id,
            name: this.meta.name,
            status: this.meta.status,
            pauseState: this.meta.pauseState,
            stopReason: this.meta.stopReason,
            modelFailure: writeWarning && this.meta.modelFailure ? { ...this.meta.modelFailure, action: writeWarning } : this.meta.modelFailure,
            quotaResumeAt: this.meta.quotaResumeAt,
            quotaAutoResumes: this.meta.quotaAutoResumes,
            logsPruned: this.meta.logsPruned ?? false,
            adaptiveConcurrency: this.modelSlots?.limit(this.meta.model || "(default)"),
            createdAt: this.meta.createdAt,
            startedAt: this.meta.startedAt,
            finishedAt: this.meta.finishedAt,
            durationMs: this.meta.startedAt && this.meta.finishedAt
                ? Math.max(0, Date.parse(this.meta.finishedAt) - Date.parse(this.meta.startedAt))
                : undefined,
            worldCommands: this.meta.worldCommands ?? "allow",
            isolation: this.meta.isolation,
            baseHead: this.meta.baseHead,
            patches: privatePatches(this),
            integration: this.meta.isolation && integrationStatus(this.journal),
            maxConcurrency: this.meta.maxConcurrency,
            scriptPath: this.meta.scriptPath,
            workspace: this.meta.workspace,
            readOnly: this.readOnly,
            permissions: { subagentSandbox: this.meta.sandbox, worldCommands: this.meta.worldCommands ?? "allow", historyReadOnly: this.readOnly },
            execution,
            writeOutcome: writeWarning ? "unknown" : undefined,
            codexRuntime: this.meta.codexRuntime,
            savedWorkflow: this.meta.savedWorkflow,
            phaseGraph: this.graphSnapshot(),
            phases: [...this.phaseNames],
            phasesTimeline: [...this.phaseNames].map((name) => ({ name, ...(this.phaseStats.get(name) ?? { asks: 0, worldRuns: 0 }) })),
            phaseInstances: entries.flatMap((entry, index) => {
                if (entry.k !== "phase")
                    return [];
                const { k, ...visit } = entry;
                return [{ id: "phase-" + index, ...visit, ...traces.get(visit.visitId ?? ""), historical: latestStart < 0 || index < latestStart }];
            }),
            agents: [...agents.values()],
            monitor,
            usageBreakdown,
            estimatedUSD: this.meta.estimatedUSD,
            forecast: this.meta.forecast,
            progress: this.meta.status === "running" ? this.progress(monitor, tokens) : this.meta.progress,
            replayedAsks: this.replayedAsks,
            holes: [...this.holesPending.values()].map((h) => ({ id: h.id, name: h.name, prompt: truncate(h.prompt, 2000) })),
            questions: [...this.visibleQuestions(entries)].map((q) => ({ id: q.id, agent: q.agent, question: q.question, evidence: q.evidence ? truncate(q.evidence, 1000) : undefined })),
            log: this.logTail.slice(-30),
            reports: this.reports.slice(-20),
            artifacts: this.artifacts,
            dashboards: this.dashboards.snapshots(),
            warnings: writeWarning ? [...this.warnings, writeWarning] : [...this.warnings],
            result: this.result,
            error: this.error,
            tokens,
            cachedTokens,
            budget: this.meta.maxTokens === undefined ? undefined : { cap: this.meta.maxTokens, spent: this.spentTokens() },
            liveLog: path.join(this.dir, "live.log"),
            supersedes: this.meta.supersedes,
            supersededBy: this.meta.supersededBy,
            rerunOf: this.meta.rerunOf,
            plan: this.meta.plan,
        };
    }
    agentOutput(options = {}) {
        return this.activity.output(options);
    }
    waitChange(timeoutMs) {
        return new Promise((resolve) => {
            const storedChanged = () => {
                if (this.isLive())
                    return false;
                try {
                    const stored = fs.readFileSync(path.join(this.dir, "meta.json"), "utf8");
                    if (!this.matchesStoredState(this.dir, stored))
                        return true;
                    const successor = committedAmendment(this.dir);
                    return successor !== undefined && successor.id !== this.meta.supersededBy;
                }
                catch {
                    // A run can be between disk updates. Check again on the next poll.
                    return false;
                }
            };
            const finish = (reason) => {
                clearTimeout(timer);
                clearInterval(poll);
                this.events.removeListener("change", changed);
                resolve(reason);
            };
            const changed = () => finish("change");
            const poll = this.isLive() ? undefined : setInterval(() => {
                if (storedChanged())
                    changed();
            }, 1000);
            const timer = setTimeout(() => finish(storedChanged() ? "change" : "timeout"), timeoutMs);
            this.events.once("change", changed);
        });
    }
}
function errLike(err) {
    if (err && typeof err === "object" && typeof err.message === "string") {
        return err;
    }
    return new Error(stringify(err));
}
/** Build a hardened vm context around any bridge (used by runs and by eval snippets). */
export const WORKFLOW_SYNC_TIMEOUT_MS = 1000;
const WORKFLOW_LOOP_LIMIT = 1_000_000;
export function realmContext(bridge) {
    let iterations = 0;
    let deadline;
    const checkLoop = () => {
        if (++iterations > WORKFLOW_LOOP_LIMIT) {
            return `Workflow synchronous execution limit exceeded after ${WORKFLOW_LOOP_LIMIT} loop iterations`;
        }
        const now = performance.now();
        if (deadline === undefined) {
            deadline = now + WORKFLOW_SYNC_TIMEOUT_MS;
            setImmediate(() => { deadline = undefined; }).unref();
        }
        if (now > deadline)
            return `Workflow synchronous execution limit exceeded after ${WORKFLOW_SYNC_TIMEOUT_MS} ms in one loop slice`;
    };
    // shortcut: the post-await time limit is checked at loop boundaries, use process isolation to bound native work between them.
    const context = vm.createContext({ __wf: { ...bridge, checkLoop } }, {
        codeGeneration: { strings: false, wasm: false },
    });
    vm.runInContext(REALM_BOOTSTRAP, context, { filename: "wf-bootstrap.js" });
    return context;
}
/** Runtime check of a typed ask result against the declared interface's fields. */
export function matchesShape(value, shape) {
    if (!shape)
        return true; // primitives and type aliases: nothing structural to check
    if (value === null || typeof value !== "object" || Array.isArray(value))
        return false;
    const obj = value;
    for (const field of shape.required) {
        if (obj[field] === undefined)
            return false;
    }
    for (const key of Object.keys(obj)) {
        if (!shape.required.includes(key) && !shape.optional.includes(key))
            return false;
    }
    return true;
}
export function serializeError(err) {
    // duck-typing: an Error thrown inside the vm is not instanceof the host Error
    if (err && typeof err === "object" && typeof err.message === "string") {
        const e = err;
        return {
            name: typeof e.name === "string" && e.name ? e.name : "Error",
            message: e.message,
            stack: typeof e.stack === "string" ? truncate(e.stack, 4000) : undefined,
        };
    }
    return { name: "Error", message: stringify(err) };
}
export function stringify(v) {
    if (typeof v === "string")
        return v;
    try {
        return JSON.stringify(v) ?? String(v);
    }
    catch {
        return String(v);
    }
}
export class Engine {
    workspace;
    options;
    runs = new Map();
    legacyRunDirs;
    sharedAskPool;
    writeQueue = new WriteQueue();
    maxActiveAsks;
    modelSlots;
    constructor(workspace, options = {}) {
        this.workspace = workspace;
        this.options = options;
        this.legacyRunDirs = new Set(options.legacyRunDirs ?? []);
        const limit = options.maxActiveAsks ?? Number(process.env.CODEX_WF_MAX_ACTIVE_AGENTS ?? 16);
        if (!Number.isInteger(limit) || limit < 1 || limit > 64)
            throw new Error("Maximum active agents must be an integer from 1 to 64.");
        this.maxActiveAsks = limit;
        this.sharedAskPool = new Pool(limit);
        if (options.adaptiveModelSlots ?? process.env.CODEX_WF_ADAPT_CONCURRENCY === "1") {
            this.modelSlots = new ModelSlots(limit, Number(process.env.CODEX_WF_MODEL_CONCURRENCY ?? Math.min(4, limit)));
        }
    }
    runsDir() {
        return this.options.runsRoot ?? path.join(this.workspace, ".codex-workflow", "runs");
    }
    includeWorkspaceHistory(workspace) {
        const dir = path.join(workspace, ".codex-workflow", "runs");
        if (path.resolve(dir) !== path.resolve(this.runsDir()))
            this.legacyRunDirs.add(dir);
    }
    createRun(opts) {
        const id = opts.id ?? newId("wf");
        if (!RUN_ID.test(id))
            throw new Error("Invalid workflow run id.");
        const dir = path.join(this.runsDir(), id);
        const workspace = opts.workspace ?? this.workspace;
        const isolation = isolationMode(opts.isolation, opts.sandbox, opts.worldCommands);
        if (isolation)
            assertExternalStorage(workspace, dir);
        const baseHead = isolation && assertCleanBase(workspace);
        fs.mkdirSync(dir, { recursive: true });
        const release = opts.id === undefined ? undefined : acquireWorkflowOwner(dir, `run ${id}`);
        let run;
        try {
            if (opts.id !== undefined && fs.existsSync(path.join(dir, "meta.json"))) {
                throw new Error(`Workflow run "${id}" already exists.`);
            }
            const scriptPath = path.join(dir, "script.ts");
            fs.writeFileSync(scriptPath, opts.script, "utf8");
            const meta = {
                id,
                name: opts.name,
                status: "awaiting_confirmation",
                createdAt: new Date().toISOString(),
                workspace, isolation, baseHead,
                workspaceFingerprint: baseHead ?? world.gitWorkspaceFingerprint(workspace),
                scriptPath,
                maxConcurrency: opts.maxConcurrency ?? Math.max(4, Math.min(16, availableParallelism())),
                maxTokens: opts.maxTokens,
                model: opts.model,
                sandbox: opts.sandbox ?? "workspace-write",
                scriptDigest: sha256(opts.script),
                worldCommands: isolation ? "deny" : opts.worldCommands,
                args: opts.args ?? {},
                savedWorkflow: opts.savedWorkflow,
                rerunOf: opts.rerunOf,
                plan: opts.plan,
                estimatedUSD: opts.estimatedUSD,
            };
            run = new WfRun({
                dir, meta, sharedAskPool: this.sharedAskPool, modelSlots: this.modelSlots, writeQueue: this.writeQueue,
                autoResumeQuota: this.options.autoResumeQuota,
            });
            run.saveMeta();
            this.runs.set(id, run);
        }
        finally {
            release?.();
        }
        if (opts.autoStart)
            run.withOwnership(() => { void run.startExecution(); });
        return run;
    }
    amendRun(old, opts) {
        return old.withOwnership(() => {
            if (old.meta.supersededBy)
                throw new Error(`run ${old.id} was superseded by ${old.meta.supersededBy}`);
            old.assertCanReplay();
            // Only a same-run resume can re-park a clarification. Amendments import settled answers.
            if (old.journal.all().some((e) => e.k === "question" && e.executionId && e.key && !old.journal.get(e.key))) {
                if (old.meta.stopReason?.startsWith("budget_exceeded")) {
                    throw new Error("The budget ran out before the writable clarification settled. An amendment could repeat edits. Review the diff and external effects with the owner, then use workflow_create with higher max_tokens for only the remaining work. Include the clarification and exclude completed edits. Get approval before starting.");
                }
                throw new Error("Resolve the writable agent's clarification in this run and let the ask finish before amending.");
            }
            const id = newId("wf");
            const dir = path.join(this.runsDir(), id);
            const isolation = isolationMode(old.meta.isolation, opts.sandbox ?? old.meta.sandbox, opts.worldCommands ?? old.meta.worldCommands);
            if (isolation)
                assertExternalStorage(old.meta.workspace, dir);
            const baseHead = isolation && assertCleanBase(old.meta.workspace, old.meta.baseHead);
            fs.mkdirSync(dir, { recursive: true });
            const scriptPath = path.join(dir, "script.ts");
            const script = opts.script ?? fs.readFileSync(old.meta.scriptPath, "utf8");
            writeFileAtomic(scriptPath, script);
            const meta = {
                id,
                name: opts.name ?? old.meta.name,
                status: "running",
                pauseState: old.meta.pauseState && "paused",
                createdAt: new Date().toISOString(),
                workspace: old.meta.workspace,
                isolation, baseHead,
                workspaceFingerprint: baseHead ?? world.gitWorkspaceFingerprint(old.meta.workspace),
                scriptPath,
                maxConcurrency: opts.maxConcurrency ?? old.meta.maxConcurrency,
                maxTokens: opts.maxTokens === null ? undefined : opts.maxTokens ?? old.meta.maxTokens,
                model: opts.model ?? old.meta.model,
                recomputeDefaultModel: opts.completedSteps === "recompute" || undefined,
                resumeCompletedModel: opts.completedSteps === "recompute" ? undefined
                    : old.meta.resumeCompletedModel ?? (opts.model !== undefined && opts.model !== old.meta.model ? old.meta.model ?? "" : undefined),
                sandbox: opts.sandbox ?? old.meta.sandbox,
                scriptDigest: sha256(script),
                worldCommands: opts.worldCommands ?? old.meta.worldCommands,
                args: old.meta.args,
                savedWorkflow: old.meta.savedWorkflow,
                plan: old.meta.scriptDigest === sha256(script) ? old.meta.plan : undefined,
                forecast: opts.forecast,
                supersedes: old.id,
                amendmentCandidate: true,
            };
            const imported = Journal.loadCache(old.dir, old.journal);
            // Results obtained with different permissions are not interchangeable.
            const workspaceChanged = meta.workspaceFingerprint === null ||
                old.meta.workspaceFingerprint === null ||
                (old.meta.workspaceFingerprint !== undefined && meta.workspaceFingerprint !== old.meta.workspaceFingerprint);
            for (const [key, entry] of imported) {
                if (entry.k === "run" || entry.k === "run_started")
                    continue;
                if (workspaceChanged || (entry.k === "ask" && meta.sandbox !== old.meta.sandbox))
                    imported.delete(key);
                else if (isolation && entry.k === "ask" && entry.patch)
                    savePatch(dir, entry.patch, readPatch(old.dir, entry.patch));
            }
            Journal.saveImportedCache(dir, imported);
            const run = new WfRun({
                dir, meta, importedCache: imported, sharedAskPool: this.sharedAskPool, modelSlots: this.modelSlots, writeQueue: this.writeQueue,
                autoResumeQuota: this.options.autoResumeQuota,
            });
            let committed = false;
            try {
                run.saveMeta();
                run.withOwnership(() => {
                    // Publish the handoff while both runs are locked. The marker is authoritative even if the old metadata write fails.
                    writeFileAtomic(path.join(old.dir, AMEND_SUCCESSOR), JSON.stringify({ id, createdAt: meta.createdAt }));
                    committed = true;
                    old.supersede(id);
                    delete meta.amendmentCandidate;
                    this.runs.set(id, run);
                    void run.startExecution();
                });
            }
            catch (error) {
                run.journal.close();
                if (!committed)
                    throw error;
                throw new Error(`Amendment committed as ${id}; resume that run. ${errLike(error).message}`, { cause: error });
            }
            return run;
        });
    }
    getRun(id) {
        if (!RUN_ID.test(id))
            throw new Error(`no workflow run "${id}": invalid run id`);
        const local = this.runs.get(id);
        if (local?.isLive())
            return local;
        const runsDir = this.runsDir();
        for (const root of [runsDir, ...this.legacyRunDirs]) {
            const dir = path.join(root, id);
            const file = path.join(dir, "meta.json");
            if (!fs.existsSync(file))
                continue;
            const serializedMeta = fs.readFileSync(file, "utf8");
            const meta = loadRunMeta(dir, serializedMeta);
            if (!meta)
                continue;
            if (local?.matchesStoredState(dir, serializedMeta) && local.meta.supersededBy === meta.supersededBy)
                return local;
            local?.journal.close();
            this.runs.delete(id);
            return new WfRun({
                dir, meta, serializedMeta, sharedAskPool: this.sharedAskPool, modelSlots: this.modelSlots, writeQueue: this.writeQueue,
                autoResumeQuota: this.options.autoResumeQuota,
                readOnly: path.resolve(root) !== path.resolve(runsDir),
                onStart: (run) => {
                    if (this.runs.get(id)?.isLive())
                        throw new Error(`run ${id} is already executing`);
                    this.runs.set(id, run);
                },
            });
        }
        throw new Error(`no workflow run "${id}" in the run store`);
    }
    async resumeDueQuotaRuns(now = Date.now(), signal) {
        const resumed = [];
        if (!this.options.autoResumeQuota)
            return resumed;
        for (const { id, meta, readOnly } of this.listRuns()) {
            if (signal?.aborted)
                break;
            if (readOnly || meta.status !== "stopped" || meta.quotaResumeAt === undefined || meta.quotaResumeAt > now)
                continue;
            try {
                if (await this.getRun(id).resumeAfterQuota(now, signal))
                    resumed.push(id);
            }
            catch {
                // Another process may have changed or acquired the run since listing it.
            }
        }
        return resumed;
    }
    listRuns() {
        const out = [];
        const seen = new Set();
        const runsDir = this.runsDir();
        for (const root of [runsDir, ...this.legacyRunDirs]) {
            if (!fs.existsSync(root))
                continue;
            const readOnly = path.resolve(root) !== path.resolve(runsDir);
            for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
                const id = entry.name;
                if (!entry.isDirectory() || !RUN_ID.test(id) || seen.has(id))
                    continue;
                const dir = path.join(root, id);
                const file = path.join(dir, "meta.json");
                if (!fs.existsSync(file))
                    continue;
                seen.add(id);
                try {
                    const meta = loadRunMeta(dir, fs.readFileSync(file, "utf8"));
                    if (typeof meta?.createdAt === "string")
                        out.push({ id, dir, meta, readOnly });
                }
                catch {
                    // unreadable run dir: skip
                }
            }
        }
        return out.sort((a, b) => b.meta.createdAt.localeCompare(a.meta.createdAt) || b.id.localeCompare(a.id));
    }
}
