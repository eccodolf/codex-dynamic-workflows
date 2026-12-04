import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { compileWorkflow, formatDiagnostics, type CompileResult } from "./compiler.js";
import { buildExecSource, spliceHoleFills } from "./transform.js";
import { Journal, type CacheEntry } from "./journal.js";
import { analyzePhases, type PhaseGraph } from "./graph.js";
import { Dashboards, renderChart, type ChartSpec, type ChartOptions } from "./dashboards.js";
import { ActivityStore, askActivityId } from "./activity.js";
import { prepareCodexRuntime, type CodexRuntime } from "./launcher.js";
import * as world from "./world.js";
import { codexAsk, parseEscalation, isAskTimeout } from "./subagent.js";
import { Deferred, Pool, extractJson, killProcessTree, newId, sha256, shortHash, truncate } from "./util.js";

export type RunStatus =
  | "awaiting_confirmation"
  | "running"
  | "waiting_holes"
  | "completed"
  | "errored"
  | "stopped"
  | "superseded";

export interface RunMeta {
  id: string;
  name: string;
  status: RunStatus;
  createdAt: string;
  workspace: string;
  scriptPath: string;
  maxConcurrency: number;
  /** Total token budget (input+output across asks). Over budget the run stops, resumable by amending the cap. */
  maxTokens?: number;
  codexRuntime?: CodexRuntime;
  model?: string;
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  args: Record<string, unknown>;
  supersedes?: string;
  supersededBy?: string;
  stopReason?: string;
}

export type { ChartSpec } from "./dashboards.js";

export interface Question {
  id: string;
  agent: string;
  question: string;
  evidence?: string;
}

/**
 * Runs once inside the freshly created vm context. Everything the workflow script can
 * touch afterwards is realm-native: facade functions are defined here (their
 * .constructor is this realm's Function), and every value coming back from the host
 * bridge is JSON-cloned into the realm, so no host promise, error or object reference
 * ever reaches script code. Determinism is enforced here too: no Date, a throwing
 * Math.random. As defense in depth, the Function.prototype.constructor chain is cut.
 */
const REALM_BOOTSTRAP = String.raw`
(() => {
  const wf = globalThis.__wf;
  delete globalThis.__wf;
  const P = Promise;
  const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  const wrap = (hostPromise) => {
    const out = P.resolve(hostPromise).then(
      (v) => clone(v),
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

  globalThis.phase = (name) => wf.phase(name);
  globalThis.log = (...values) => wf.log(...values);
  globalThis.report = (item, tag, site, phase) => wf.report(pass(item), tag, site, phase);
  const agentMethods = new WeakMap();
  globalThis.agent = (name, opts) => {
    const handle = wf.agent(name, pass(opts));
    const api = { ask: (prompt, typeName, phase) => wrap(handle.ask(prompt, typeName, phase)) };
    agentMethods.set(api, api.ask);
    return api;
  };
  globalThis.__wfPrepareAsk = (receiver, typeName, phase, optionalReceiver = false, optionalMethod = false) => {
    if (optionalReceiver && receiver == null) return undefined;
    const method = receiver.ask;
    if (optionalMethod && method == null) return undefined;
    return (prompt) => Reflect.apply(method, receiver, agentMethods.get(receiver) === method ? [prompt, typeName, phase] : [prompt]);
  };
  globalThis.hole = (name, prompt, body) =>
    body !== undefined ? (wf.phase?.(name), P.resolve().then(body)) : wrap(wf.hole(name, prompt));
  globalThis.future = (body) => P.resolve().then(body);
  globalThis.model = (key, table) => ({ __wfModel: table[key] });
  globalThis.channel = (name) => {
    const ch = wf.channel(name);
    return {
      send: (item) => ch.send(pass(item)),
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
  globalThis.world = { run: (cmd, args, o, phase) => wrap(wf.worldRun(cmd, pass(args), pass(o), phase)) };
  globalThis.files = {
    glob: (pattern) => wrap(wf.filesGlob(pattern)),
    read: (file, o) => wrap(wf.filesRead(file, pass(o))),
    grep: (pattern, glob, o) => wrap(wf.filesGrep(pattern, glob, pass(o))),
  };
  globalThis.git = { changedFiles: (base) => wrap(wf.gitChanged(base)) };

  // determinism: no clock, no randomness
  globalThis.Date = undefined;
  Math.random = () => { throw new Error("Math.random is not allowed: a replayed run must be deterministic"); };

  // defense in depth: cut the .constructor.constructor escape chain in this realm
  try {
    Object.defineProperty(Function.prototype, "constructor", { value: undefined, configurable: false, writable: false });
  } catch (e) { /* engines that keep it non-configurable simply keep the chain, which the realm isolation already covers */ }
})();
`;

const activeExecutions = new Set<WfRun>();
const TERMINAL_STATUSES = new Set<RunStatus>(["completed", "errored", "superseded", "stopped"]);
const RUN_ID = /^wf-[a-z0-9]+-[a-z0-9]+$/;
function attributeUnhandledRejection(reason: unknown): void {
  // A raw promise the script created and never awaited: fail the run that owns it.
  for (const run of activeExecutions) {
    if (run.isLive()) {
      run.failRun({ name: "UnhandledRejection", message: truncate(String(reason), 2000) });
      return;
    }
  }
}
process.on("unhandledRejection", attributeUnhandledRejection);
/** Exposed for tests: fire the same attribution a raw vm rejection would. */
export function __testUnhandledRejection(reason: unknown): void {
  attributeUnhandledRejection(reason);
}

export class WfRun {
  readonly events = new EventEmitter();
  readonly id: string;
  readonly dir: string;
  readonly readOnly: boolean;
  meta: RunMeta;
  journal: Journal;
  private importedCache = new Map<string, CacheEntry>();
  private compile: CompileResult | undefined;
  private runtimePromise: Promise<CodexRuntime> | undefined;
  private activity: ActivityStore;
  private serializedMeta: string | undefined;
  private readonly onStart: ((run: WfRun) => void) | undefined;

  private executing = false;
  private settled = false;
  private mainPending = false;
  private opSeq = 0;
  private pendingOps = new Map<number, { label: string; phase?: string }>();
  private graphSource = "";
  private graphCache: PhaseGraph | undefined;
  private askPool: Pool;
  private agentNames = new Set<string>();
  private anonCounter = 0;
  private phaseSeq = 0;
  private phaseNames = new Set<string>();
  private children = new Set<ChildProcess>();
  private channels = new Set<{ name: string; closed: boolean; queue: unknown[]; waiters: Array<Deferred<IteratorResult<unknown>>> }>();
  private questionSeq = 0;
  /** Phase marker seen last; asks and world.runs are attributed to it as an approximate timeline. */
  private currentPhase = "";
  /** Bumped per execution: an op left over from a stopped execution never journals. */
  private execGeneration = 0;
  private phaseStats = new Map<string, { asks: number; worldRuns: number }>();
  /** Resolved by finish(); lets startExecution give up on a main promise that can never settle. */
  private abandonedSignal = new Deferred<void>();

  // live view, rebuilt from the journal when loading a run from disk
  holesPending = new Map<string, { id: string; name: string; prompt: string }>();
  questionsPending = new Map<string, Question & { key?: string; deferred: Deferred<string> }>();
  logTail: string[] = [];
  reports: { item: unknown; tag?: string }[] = [];
  private dashboards = new Dashboards();
  private reportIds = new Set<string>();
  private reportCounts = new Map<string, number>();
  artifacts: Record<string, unknown>[] = [];
  warnings = new Set<string>();
  replayedAsks = 0;
  result: unknown;
  error: unknown;

  isLive(): boolean {
    return this.executing && !this.settled && this.mainPending;
  }

  constructor(opts: {
    dir: string;
    meta: RunMeta;
    importedCache?: Map<string, CacheEntry>;
    readOnly?: boolean;
    serializedMeta?: string;
    onStart?: (run: WfRun) => void;
  }) {
    this.id = opts.meta.id;
    this.dir = opts.dir;
    this.readOnly = opts.readOnly ?? false;
    this.meta = opts.meta;
    this.serializedMeta = opts.serializedMeta;
    this.onStart = opts.onStart;
    this.askPool = new Pool(opts.meta.maxConcurrency);
    this.journal = new Journal(opts.dir, this.readOnly, opts.serializedMeta === undefined);
    this.activity = new ActivityStore(opts.dir, this.readOnly);
    if (opts.importedCache) this.importedCache = opts.importedCache;
    this.rebuildLiveView();
    this.events.setMaxListeners(50);
  }

  matchesStoredState(dir: string, serializedMeta: string): boolean {
    return this.dir === dir && this.serializedMeta === serializedMeta && this.journal.isCurrent();
  }

  assertWritable(): void {
    if (this.readOnly) throw new Error(`legacy run ${this.id} is read-only; it cannot be changed or resumed`);
  }

  // ---------------------------------------------------------------- lifecycle

  async startExecution(): Promise<void> {
    this.assertWritable();
    if (this.executing) throw new Error(`run ${this.id} is already executing`);
    this.onStart?.(this);
    this.executing = true;
    this.activity.beginExecution();
    this.runtimePromise = undefined;
    this.result = undefined;
    this.error = undefined;
    this.stopped = false;
    this.settled = false;
    const generation = ++this.execGeneration;
    this.abandonedSignal = new Deferred<void>();
    this.mainPending = false;
    this.pendingOps.clear();
    this.holesPending.clear();
    this.questionsPending.clear();
    this.channels.clear();
    this.agentNames.clear();
    this.currentPhase = "";
    this.phaseStats = new Map<string, { asks: number; worldRuns: number }>();
    this.anonCounter = 0;
    this.phaseSeq = 0;
    this.reportCounts.clear();
    this.replayedAsks = 0;
    activeExecutions.add(this);
    this.live(`--- run "${this.meta.name}" (${this.id}) ${this.journal.all().length > 0 ? "resumed" : "started"} ---`);
    this.setStatus("running");

    const source = fs.readFileSync(this.meta.scriptPath, "utf8");
    const compiled = compileWorkflow(this.meta.scriptPath, source, "run");
    this.compile = compiled;
    if (!compiled.ok) {
      this.failRun({ name: "ScriptError", message: `the script no longer compiles:\n${formatDiagnostics(compiled.diagnostics)}` });
      return;
    }

    const execJs = buildExecSource(source);
    const context = this.buildSandbox();
    try {
      const script = new vm.Script(execJs, { filename: this.meta.scriptPath });
      const main = script.runInContext(context) as Promise<unknown>;
      this.mainPending = true;
      main.catch(() => undefined); // post-abandonment rejections must not kill the host
      const raced = await Promise.race([
        main.then(
          (v) => ({ settled: true as const, value: v }),
          (e) => ({ settled: true as const, error: e }),
        ),
        this.abandonedSignal.promise.then(() => ({ settled: false as const })),
      ]);
      if (!raced.settled || generation !== this.execGeneration) return; // finish() already recorded the outcome
      if ("error" in raced) this.failRun(serializeError(raced.error));
      else this.settleSuccess(raced.value);
    } catch (err) {
      this.failRun(serializeError(err));
    }
  }

  private settleSuccess(result: unknown): void {
    this.mainPending = false;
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
    if (this.holesPending.size > 0) {
      this.result = result;
      this.finish("waiting_holes");
      return;
    }
    this.result = result;
    this.finish("completed");
  }

  failRun(error: unknown): void {
    this.assertWritable();
    this.mainPending = false;
    if (this.stopped) {
      this.finish("stopped");
      return;
    }
    this.error = error;
    this.finish("errored");
  }

  private finish(status: RunStatus): void {
    this.executing = false;
    this.settled = true;
    // nothing from this execution may settle into the journal anymore — an orphaned
    // codex process can still resolve its ask after a stop, and the resumed execution
    // must re-dispatch it instead of replaying a late write
    this.execGeneration++;
    this.activity.finishPending("stopped", `run ${status}`);
    this.killChildren();
    activeExecutions.delete(this);
    this.meta.status = status;
    this.journal.append({ k: "outcome", result: this.result, error: this.error });
    this.journal.append({
      k: "status",
      status,
      detail: status === "superseded" ? this.meta.supersededBy : status === "completed" || status === "waiting_holes" ? undefined : this.error ? stringify(this.error) : this.meta.stopReason,
    });
    this.saveMeta();
    this.live(
      status === "completed"
        ? `status: completed — ${truncate(stringify(this.result), 300)}`
        : status === "errored"
          ? `status: errored — ${truncate(stringify(this.error), 300)}`
          : `status: ${status}${this.meta.stopReason ? ` (${this.meta.stopReason})` : ""}`,
    );
    this.abandonedSignal.resolve();
    this.notify();
  }

  stopped = false;

  stop(reason: string): void {
    this.assertWritable();
    if (TERMINAL_STATUSES.has(this.meta.status)) return;
    this.stopped = true;
    this.meta.stopReason = reason;
    this.killChildren();
    for (const q of this.questionsPending.values()) {
      q.deferred.reject(new Error(`run stopped while the question waited`));
    }
    // wake parked channel consumers so their stages end instead of hanging the script
    for (const ch of this.channels) {
      if (!ch.closed) {
        ch.closed = true;
        for (const w of ch.waiters) w.resolve({ value: undefined, done: true });
        ch.waiters = [];
      }
    }
    if (this.meta.supersededBy) {
      this.finish("superseded");
    } else if (!this.executing) {
      this.finish("stopped");
    } else {
      // in-flight ops reject via killed children; if the main promise still cannot settle, force it
      setImmediate(() => {
        if (this.executing && this.stopped) this.finish("stopped");
      });
    }
  }

  resume(): void {
    this.assertWritable();
    if (this.executing) throw new Error(`run ${this.id} is executing in this process`);
    // "running" here means the process that owned it exited (interrupted): that is resumable
    if (this.meta.status !== "stopped" && this.meta.status !== "running") {
      throw new Error(`run ${this.id} is ${this.meta.status}; only a stopped or interrupted run resumes (an errored run needs workflow_amend, a completed one another amendment)`);
    }
    this.stopped = false;
    this.meta.stopReason = undefined;
    void this.startExecution();
  }

  fillHole(holeName: string, fillText: string): { ok: true; restarted: boolean } | { ok: false; diagnostics: string } {
    this.assertWritable();
    if (!this.holesPending.size && !this.journal.all().some((e) => e.k === "hole_open")) {
      throw new Error(`run ${this.id} has no holes to fill`);
    }
    const source = fs.readFileSync(this.meta.scriptPath, "utf8");
    const { source: splicedSource, spliced } = spliceHoleFills(source, { [holeName]: fillText });
    if (!spliced.includes(holeName)) {
      return { ok: false, diagnostics: `no unfilled hole named "${holeName}" in this run's script` };
    }
    const compiled = compileWorkflow(this.meta.scriptPath, splicedSource, "run");
    if (!compiled.ok) {
      return { ok: false, diagnostics: formatDiagnostics(compiled.diagnostics) };
    }
    fs.writeFileSync(this.meta.scriptPath, splicedSource, "utf8");
    this.journal.append({ k: "hole_filled", id: `hole#${shortHash(holeName)}`, name: holeName });
    this.live(`hole "${holeName}" filled; replaying from the journal`);
    this.holesPending.clear();
    if (this.meta.status === "stopped") return { ok: true, restarted: false };
    // abandon the parked execution and replay: settled steps come from the journal at no cost
    this.stopped = true;
    this.killChildren();
    void this.startExecution();
    return { ok: true, restarted: true };
  }

  answerQuestion(questionId: string, answer: string): void {
    this.assertWritable();
    const q = this.questionsPending.get(questionId);
    if (!q) {
      throw new Error(`no pending question "${questionId}" in run ${this.id}`);
    }
    this.questionsPending.delete(questionId);
    this.journal.append({ k: "question_answer", id: questionId, answer });
    this.live(`answer to ${questionId}: ${truncate(answer, 300)}`);
    q.deferred.resolve(answer);
    this.notify();
  }

  supersede(successorId: string): void {
    this.assertWritable();
    this.meta.supersededBy = successorId;
    if (TERMINAL_STATUSES.has(this.meta.status)) this.setStatus("superseded", successorId);
    else this.stop("superseded");
  }

  // ------------------------------------------------------------------ sandbox

  /**
   * The bridge is the ONLY host object placed in the sandbox; a bootstrap script runs
   * inside the vm realm, defines the whole facade as realm-native functions, clones every
   * value crossing back into the realm (so no host promise/object is ever reachable from
   * script code — that is what closed the `.constructor.constructor` escape), and drops
   * the bridge from the global.
   */
  private buildBridge(): Record<string, unknown> {
    return {
      phase: (name: string) => {
        this.journal.append({ k: "phase", name, seq: this.phaseSeq++ });
        if (this.phaseNames.size < 200) this.phaseNames.add(name);
        this.currentPhase = name;
        this.live(`phase: ${name}`);
        this.notify();
      },
      log: (...values: unknown[]) => {
        const line = values.map((v) => (typeof v === "string" ? v : stringify(v))).join(" ");
        this.journal.append({ k: "log", line });
        this.logTail.push(line);
        if (this.logTail.length > 400) this.logTail.splice(0, this.logTail.length - 400);
        this.live(line);
      },
      report: (item: unknown, tag?: string, site?: string) => this.recordReport(item, tag, site),
      agent: (name: unknown, opts: unknown) => this.makeAgent(name as string | undefined, opts as { system?: string; model?: unknown } | undefined),
      hole: (name: string, prompt: string) => this.makeHole(name, prompt, undefined),
      channel: (name: string) => this.makeChannel(name),
      artifactFile: (id: string, p: string, o?: { title?: string; description?: string; primary?: boolean }) =>
        this.artifactFile(id, p, o),
      artifactMarkdown: (id: string, content: string, o?: { title?: string; description?: string; primary?: boolean }) =>
        this.artifactMarkdown(id, content, o),
      artifactChart: (id: string, spec: unknown, o?: { title?: string; description?: string; primary?: boolean }) =>
        this.artifactChart(id, spec as ChartSpec, o),
      runInfo: () => ({ id: this.id, resumedFrom: this.meta.supersedes }),
      argsValue: () => this.meta.args,
      worldRun: (cmd: string, args: unknown[], o?: { timeoutMs?: number; cwd?: string; output?: "capture" | "discard" | { tail: number } }, phase?: string) =>
        this.worldRun(cmd, (args ?? []) as string[], o, phase),
      filesGlob: (pattern: string) =>
        this.cachedRead(
          `f|glob|${pattern}`,
          `files.glob ${pattern}`,
          () => world.globFiles(this.meta.workspace, pattern),
          (result) => ({ k: "glob", key: `f|glob|${pattern}`, pattern, result: result as string[] }),
        ),
      filesRead: (file: string, o?: { maxBytes?: number }) =>
        this.cachedRead(
          `f|read|${file}|${o?.maxBytes ?? "d"}`,
          `files.read ${file}`,
          () => world.readFileCapped(this.meta.workspace, file, o?.maxBytes),
          (result) => ({ k: "read", key: `f|read|${file}|${o?.maxBytes ?? "d"}`, file, result: result as string }),
        ),
      filesGrep: (pattern: string, glob: string, o?: { maxResults?: number }) =>
        this.cachedRead(
          `f|grep|${pattern}|${glob}|${o?.maxResults ?? "d"}`,
          `files.grep ${pattern}`,
          () => world.grepFiles(this.meta.workspace, pattern, glob, o?.maxResults),
          (result) => ({ k: "grep", key: `f|grep|${pattern}|${glob}|${o?.maxResults ?? "d"}`, pattern, glob, result: result as string[] }),
        ),
      gitChanged: (base?: string) =>
        this.cachedRead(
          `g|git|${base ?? ""}`,
          `git.changedFiles`,
          () => world.gitChangedFiles(this.meta.workspace, base),
          (result) => ({ k: "git", key: `g|git|${base ?? ""}`, base, result: result as string[] }),
        ),
    };
  }

  private buildSandbox(): vm.Context {
    return realmContext(this.buildBridge());
  }

  private makeAgent(
    name: string | undefined,
    opts: { system?: string; model?: unknown; budget?: { webSearch?: number } } | undefined,
  ): { ask: (prompt: string, typeName?: string, phaseName?: string) => Promise<unknown> } {
    let agentName: string;
    if (typeof name === "string" && name.length > 0) {
      if (this.agentNames.has(name)) {
        throw new Error(`duplicate subagent name "${name}": two subagents in one run may not share a name — name per item in a fan-out (agent(\`judge-${"item"}\`))`);
      }
      this.agentNames.add(name);
      agentName = name;
    } else {
      agentName = `@${++this.anonCounter}`;
    }
    let seq = 0;
    let sessionId: string | undefined;
    // a literal id or a ModelRef from model(key, table); undefined means the run default
    const rawModel = opts?.model;
    const modelId =
      typeof rawModel === "string"
        ? rawModel
        : rawModel && typeof rawModel === "object" && typeof (rawModel as { __wfModel?: unknown }).__wfModel === "string"
          ? (rawModel as { __wfModel: string }).__wfModel
          : undefined;
    const askModel = (): string => modelId ?? this.meta.model ?? "";
    return {
      ask: (prompt: string, typeName?: string, phaseName?: string) => {
        const phase = phaseName ?? this.currentPhase;
        if (typeof prompt !== "string" || prompt.length === 0) {
          return Promise.reject(new Error(`ask() needs a non-empty prompt`));
        }
        const askSeq = ++seq;
        const key = `a|${agentName}|${askSeq}|${sha256(JSON.stringify([prompt, opts?.system ?? "", askModel(), typeName ?? ""]))}`;
        const activityId = askActivityId(key);
        const cached = this.lookup(key);
        if (cached && cached.k === "ask") {
          this.replayedAsks++;
          if (cached.sessionId) sessionId = cached.sessionId;
          this.activity.savedResult({ id: activityId, agent: agentName, seq: askSeq, phase, model: askModel() || undefined, tokens: cached.tokens, cachedTokens: cached.cachedTokens }, cached.result);
          return Promise.resolve(cached.result);
        }
        this.attributeToPhase("asks", phase);
        const generation = this.execGeneration;
        this.activity.queue({ id: activityId, agent: agentName, seq: askSeq, phase, model: askModel() || undefined });
        this.notify();
        return this.facadeOp(`ask ${agentName}#${askSeq}`, (resolve, reject) => {
          void this.askPool
            .run(async () => {
              try {
                if (generation !== this.execGeneration || this.stopped) throw new Error("Run stopped before queued ask started.");
                // Re-park an unanswered escalation instead of paying for another dispatch.
                const reopened = this.unansweredQuestionFor(key);
                let first: { text: string; sessionId?: string; tokens?: number; cachedTokens?: number };
                let escalated: { question: string; evidence?: string; answer: string } | undefined;
                let text: string;
                if (reopened) {
                  this.activity.transition(activityId, "waiting_question", "waiting for an answer", { pid: undefined });
                  const answer = await this.reparkQuestion(reopened);
                  escalated = { question: reopened.question, evidence: reopened.evidence, answer };
                  first = { text: answer };
                  text = answer;
                } else {
                  first = await this.dispatchAsk(agentName, prompt, typeName, { system: opts?.system as string | undefined, model: askModel() }, sessionId, activityId);
                  text = first.text;
                  if (generation !== this.execGeneration) { resolve(text); return; }
                  sessionId = first.sessionId ?? sessionId;
                  const esc = parseEscalation(text);
                  if (esc) {
                    this.activity.transition(activityId, "waiting_question", "waiting for an answer", { pid: undefined });
                    escalated = { ...esc, answer: await this.parkQuestion(key, agentName, esc) };
                    text = escalated.answer;
                  }
                }
                let result: unknown = text;
                if (!escalated && typeName && this.compile?.typeText[typeName]) {
                  let parsed = extractJson(text);
                  if (parsed !== undefined && !matchesShape(parsed, this.compile.typeShape[typeName])) parsed = undefined;
                  if (parsed === undefined) {
                    this.activity.transition(activityId, "retrying", "retry: invalid typed response");
                    this.notify();
                    const retry = await this.dispatchAsk(
                      agentName,
                      `Task (again): ${prompt.slice(0, 400)}\n\nYour previous reply was not valid JSON for the required type. Reply again with ONLY the JSON, no prose, no fences.`,
                      typeName,
                      { system: opts?.system as string | undefined, model: askModel() },
                      sessionId,
                      activityId,
                    );
                    text = retry.text;
                    sessionId = retry.sessionId ?? sessionId;
                    parsed = extractJson(text);
                  }
                  if (parsed === undefined) throw new Error(`subagent "${agentName}" (ask #${askSeq}) never produced JSON matching type ${typeName} (required fields: ${(this.compile.typeShape[typeName]?.required ?? []).join(", ") || "—"}); last reply: ${truncate(text, 800)}`);
                  result = parsed;
                }
                if (generation !== this.execGeneration) { resolve(result); return; }
                this.journal.append({
                  k: "ask", key, phase, agent: agentName, seq: askSeq, prompt, typeName,
                  model: askModel() || undefined, result, sessionId,
                  tokens: first.tokens, cachedTokens: first.cachedTokens, escalated,
                });
                this.activity.complete(activityId, result);
                this.notify();
                this.live(`ask ${agentName}#${askSeq} settled${first.tokens ? ` (${first.tokens} tokens${first.cachedTokens ? `, ${first.cachedTokens} cached` : ""})` : ""}`);
                this.enforceBudget();
                resolve(result);
              } catch (err) {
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

  private async dispatchAsk(
    agent: string,
    prompt: string,
    typeName: string | undefined,
    opts: { system?: string; model?: string } | undefined,
    sessionId: string | undefined,
    activityId: string,
  ): Promise<{ text: string; sessionId?: string; tokens?: number; cachedTokens?: number }> {
    const generation = this.execGeneration;
    const current = (): boolean => this.executing && !this.stopped && generation === this.execGeneration;
    this.activity.transition(activityId, "starting", "checking Codex launcher");
    this.notify();
    const runtime = await this.prepareRuntime();
    if (!current()) throw new Error("Run stopped before Codex launch.");
    const attempt = async (): Promise<Awaited<ReturnType<typeof codexAsk>>> => {
      if (!current()) throw new Error("Run stopped before Codex launch.");
      const attemptId = this.activity.beginAttempt(activityId, runtime.version);
      const res = await codexAsk(
        {
          runtime,
          cwd: this.meta.workspace,
          prompt,
          system: opts?.system,
          model: opts?.model ?? this.meta.model,
          sandbox: this.meta.sandbox,
          typeText: typeName ? this.compile?.typeText[typeName] : undefined,
          resumeSessionId: sessionId,
          onEvent: (event) => {
            if (!current()) return;
            this.activity.observe(activityId, attemptId, event);
            if (event.kind === "warning") this.recordWarning(event.text);
            this.events.emit("activity");
          },
        },
        (child) => {
          if (!current()) { killProcessTree(child); return; }
          this.children.add(child);
          child.once("spawn", () => {
            if (!current()) { killProcessTree(child); return; }
            this.activity.transition(activityId, "running", "Codex process started", { pid: child.pid, cliVersion: runtime.version });
            this.notify();
          });
          child.once("close", () => {
            this.children.delete(child);
            if (current()) { this.activity.processExited(activityId, attemptId); this.notify(); }
          });
        },
      );
      if (current()) for (const w of res.warnings) this.recordWarning(w);
      return res;
    };
    try {
      return await attempt();
    } catch (err) {
      if (isAskTimeout(err) && current()) {
        this.live(`ask ${agent} stalled; retrying once`);
        this.activity.transition(activityId, "retrying", "retry: Codex turn timed out", { pid: undefined });
        this.notify();
        return await attempt();
      }
      throw err;
    }
  }

  private prepareRuntime(): Promise<CodexRuntime> {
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
  recordWarning(message: string): void {
    if (this.warnings.has(message)) return;
    this.warnings.add(message);
    this.journal.append({ k: "warning", message });
    this.live(`warning: ${truncate(message, 300)}`);
    this.notify();
  }

  /** Total tokens spent on asks so far (input+output, cached counted at full price). */
  spentTokens(): number {
    return this.journal.all().reduce((sum, e) => sum + (e.k === "ask" && e.tokens ? e.tokens : 0), 0);
  }

  /** Stop the run when the declared token budget is exhausted; an amend that raises the cap resumes it. */
  private enforceBudget(): void {
    const cap = this.meta.maxTokens;
    if (cap === undefined || !this.executing) return;
    const spent = this.spentTokens();
    if (spent <= cap) return;
    this.live(`budget exceeded: ${spent} tokens spent of the ${cap} cap — stopping the run`);
    this.stop(`budget_exceeded (${spent}/${cap} tokens)`);
  }

  /** Attribute a dispatched ask/world.run to the phase marker seen last (approximate timeline). */
  private attributeToPhase(kind: "asks" | "worldRuns", phase = this.currentPhase): void {
    if (!phase) return;
    const stats = this.phaseStats.get(phase) ?? { asks: 0, worldRuns: 0 };
    stats[kind]++;
    this.phaseStats.set(phase, stats);
  }

  private parkQuestion(key: string, agent: string, esc: { question: string; evidence?: string }): Promise<string> {
    const id = `dwfq-${newId("q")}`;
    this.questionSeq++;
    const deferred = new Deferred<string>();
    this.questionsPending.set(id, { id, agent, question: esc.question, evidence: esc.evidence, key, deferred });
    this.journal.append({ k: "question", id, agent, question: esc.question, evidence: esc.evidence, key });
    this.live(`question ${id} from ${agent}: ${truncate(esc.question, 300)}`);
    this.notify();
    return deferred.promise;
  }

  /** An escalation this ask parked earlier that was never answered (a process restart in between). */
  private unansweredQuestionFor(key: string): (Question & { key?: string }) | undefined {
    const answered = new Set<string>();
    let found: Question & { key?: string } | undefined;
    for (const e of this.journal.all()) {
      if (e.k === "question_answer") answered.add(e.id);
      else if (e.k === "question" && e.key === key) found = { id: e.id, agent: e.agent, question: e.question, evidence: e.evidence, key: e.key };
    }
    return found && !answered.has(found.id) ? found : undefined;
  }

  /** Re-register an unanswered journaled question under its original id and wait again. */
  private reparkQuestion(q: Question & { key?: string }): Promise<string> {
    const deferred = new Deferred<string>();
    this.questionsPending.set(q.id, { ...q, deferred });
    this.live(`question ${q.id} re-parked after restart: ${truncate(q.question, 300)}`);
    this.notify();
    return deferred.promise;
  }

  /** One human-readable line in <run>/live.log — the tail -f channel for a running workflow. */
  live(line: string): void {
    try {
      const stamp = new Date().toISOString().slice(11, 19);
      fs.appendFileSync(path.join(this.dir, "live.log"), `[${stamp}] ${line}\n`, "utf8");
    } catch {
      // the live log is best-effort; a run never fails because narration could not be written
    }
  }

  private makeHole(name: string, prompt: string, body?: () => unknown): Promise<unknown> {
    if (body) {
      return Promise.resolve().then(() => body());
    }
    const id = `hole#${shortHash(name)}`;
    const seenOpen = this.journal.all().some((e) => e.k === "hole_open" && e.id === id);
    const seenFilled = this.journal.all().some((e) => e.k === "hole_filled" && e.id === id);
    if (!seenOpen || seenFilled) {
      this.journal.append({ k: "hole_open", id, name, prompt });
      this.live(`waiting at hole "${name}": ${truncate(prompt, 300)}`);
    }
    if (!this.holesPending.has(id)) {
      this.holesPending.set(id, { id, name, prompt });
    }
    this.notify();
    this.scheduleSettlementCheck();
    const deferred = new Deferred<unknown>();
    // the hole parks this branch forever in this execution; a fill replays the run
    return deferred.promise;
  }

  private makeChannel(name: string): { send: (item: unknown) => void; close: () => void; next: () => Promise<IteratorResult<unknown>> } {
    const channel = {
      name,
      closed: false,
      queue: [] as unknown[],
      waiters: [] as Array<Deferred<IteratorResult<unknown>>>,
      send: (item: unknown) => {
        if (channel.closed) throw new Error(`send() on closed channel "${name}"`);
        const waiter = channel.waiters.shift();
        if (waiter) waiter.resolve({ value: item, done: false });
        else channel.queue.push(item);
      },
      close: () => {
        if (channel.closed) return;
        channel.closed = true;
        for (const w of channel.waiters) w.resolve({ value: undefined, done: true });
        channel.waiters = [];
      },
      next: (): Promise<IteratorResult<unknown>> => {
        if (channel.queue.length > 0) {
          return Promise.resolve({ value: channel.queue.shift(), done: false } as IteratorResult<unknown>);
        }
        if (channel.closed) return Promise.resolve({ value: undefined, done: true } as IteratorResult<unknown>);
        const deferred = new Deferred<IteratorResult<unknown>>();
        channel.waiters.push(deferred);
        this.scheduleSettlementCheck();
        return deferred.promise;
      },
    };
    this.channels.add(channel);
    return channel;
  }

  private worldRun(
    cmd: string,
    args: string[],
    o: { timeoutMs?: number; cwd?: string; output?: "capture" | "discard" | { tail: number } } | undefined,
    phaseName?: string,
  ): Promise<world.RunResult> {
    const phase = phaseName ?? this.currentPhase;
    const key = `w|${cmd}|${sha256(JSON.stringify(args))}|${o?.cwd ?? "."}`;
    const cached = this.lookup(key);
    if (cached && cached.k === "run") {
      const r = cached.result as { __error?: { code: string; message: string } } & world.RunResult;
      if (r && r.__error) return Promise.reject(new world.WorldError(r.__error.code as never, r.__error.message));
      return Promise.resolve(cached.result as world.RunResult);
    }
    this.attributeToPhase("worldRuns", phase);
    const generation = this.execGeneration;
    return this.facadeOp(`world.run ${cmd}`, (resolve, reject) => {
      world
        .runCommand(path.resolve(this.meta.workspace, o?.cwd ?? "."), cmd, args, o)
        .then((result) => {
          if (generation !== this.execGeneration) { resolve(result); return; }
          this.journal.append({ k: "run", key, phase, cmd, args, result });
          this.live(`world.run ${cmd} ${args.join(" ").slice(0, 80)} → exit ${result.exitCode}`);
          resolve(result);
        })
        .catch((err: unknown) => {
          const we = err as world.WorldError;
          if (we && typeof we === "object" && "code" in we) {
            this.journal.append({
              k: "run",
              key,
              cmd,
              args,
              result: { exitCode: -1, stdout: "", stderr: "", __error: { code: we.code, message: we.message } } as never,
            });
          }
          reject(err);
        });
    }, phase);
  }

  private cachedRead<T>(
    key: string,
    label: string,
    compute: () => T,
    toEntry: (result: T | { __error: { code: string; message: string } }) => Parameters<Journal["append"]>[0],
  ): Promise<T> {
    const cached = this.lookup(key);
    if (cached) {
      const r = (cached as { result: { __error?: { code: string; message: string } } }).result as
        | { __error?: { code: string; message: string } }
        | undefined;
      if (r && typeof r === "object" && r.__error) {
        return Promise.reject(new world.WorldError(r.__error.code as never, r.__error.message));
      }
      return Promise.resolve((cached as { result: T }).result);
    }
    const generation = this.execGeneration;
    return this.facadeOp(label, (resolve, reject) => {
      try {
        const result = compute();
        if (generation === this.execGeneration) this.journal.append(toEntry(result));
        resolve(result);
      } catch (err) {
        const we = err as world.WorldError;
        if (we && typeof we === "object" && "code" in we && generation === this.execGeneration) {
          this.journal.append(toEntry({ __error: { code: we.code, message: we.message } }));
        }
        reject(err);
      }
    });
  }

  private facadeOp<T>(label: string, run: (resolve: (v: T) => void, reject: (e: unknown) => void) => void, phase?: string): Promise<T> {
    const opId = ++this.opSeq;
    if (!this.executing || this.stopped) {
      return Promise.reject(new Error(`the run is no longer executing; ${label} was refused`));
    }
    this.pendingOps.set(opId, { label, phase });
    this.notify();
    const promise = new Promise<T>((resolve, reject) => {
      run(
        (v) => {
          this.pendingOps.delete(opId);
          this.notify();
          resolve(v);
          this.scheduleSettlementCheck();
        },
        (e) => {
          this.pendingOps.delete(opId);
          this.notify();
          reject(e);
          this.scheduleSettlementCheck();
        },
      );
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
  private scheduleSettlementCheck(): void {
    setImmediate(() => {
      if (!this.executing || this.stopped || this.settled || !this.mainPending) return;
      if (this.pendingOps.size > 0 || this.questionsPending.size > 0) return;
      const stuck = [...this.channels.values()].find((c) => !c.closed && c.waiters.length > 0 && c.queue.length === 0);
      if (stuck) {
        this.failRun({
          name: "ChannelDeadlock",
          message: `channel "${stuck.name}" has a consumer waiting but nobody can send any more: close the channel in the producing stage's finally`,
        });
        return;
      }
      if (this.holesPending.size > 0) {
        // every branch that can still run has parked at a hole: the run waits for a fill
        this.finish("waiting_holes");
      }
    });
  }

  private artifactFile(id: string, p: string, o?: { title?: string; description?: string; primary?: boolean }): Promise<void> {
    return this.facadeOp(`artifact.file ${id}`, (resolve, reject) => {
      try {
        const resolved = world.resolveInside(this.meta.workspace, p);
        if (!fs.existsSync(resolved)) {
          reject(new Error(`artifact.file("${id}", "${p}"): the file does not exist yet — hand the gap to a subagent and publish again`));
          return;
        }
        this.recordArtifact({ k: "artifact", id, kind: "file", path: p, title: o?.title, description: o?.description, primary: o?.primary, version: 0 });
        resolve();
      } catch (err) {
        reject(errLike(err));
      }
    });
  }

  private artifactMarkdown(id: string, content: string, o?: { title?: string; description?: string; primary?: boolean }): Promise<void> {
    return this.facadeOp(`artifact.markdown ${id}`, (resolve, reject) => {
      try {
        const version = 1 + this.artifacts.filter((a) => a.id === id).length;
        const file = path.join(this.dir, "artifacts", version > 1 ? `${id}.v${version}.md` : `${id}.md`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, "utf8");
        this.recordArtifact({ k: "artifact", id, kind: "markdown", path: file, title: o?.title, description: o?.description, primary: o?.primary, version });
        resolve();
      } catch (err) {
        reject(errLike(err));
      }
    });
  }

  private artifactChart(id: string, spec: ChartSpec, options?: ChartOptions): Promise<void> {
    return this.facadeOp(`artifact.chart ${id}`, (resolve, reject) => {
      try {
        const changed = this.dashboards.define(id, spec, options);
        const previous = this.artifacts.find((a) => a.id === id && a.kind === "chart");
        if (!changed && previous) { resolve(); return; }
        const version = Number(previous?.version ?? 0) + 1;
        const file = path.join(this.dir, "artifacts", version > 1 ? `${id}.v${version}.md` : `${id}.md`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const chart = this.dashboards.snapshots().find((d) => d.id === id)!;
        fs.writeFileSync(file, renderChart(chart), "utf8");
        this.journal.append({ k: "chart", id, spec, options });
        this.recordArtifact({ k: "artifact", id, kind: "chart", path: file, title: chart.title, description: options?.description, primary: options?.primary, version });
        resolve();
      } catch (err) {
        reject(errLike(err));
      }
    });
  }

  private recordReport(item: unknown, tag?: string, site = ""): void {
    const occurrence = this.reportCounts.get(site) ?? 0;
    this.reportCounts.set(site, occurrence + 1);
    const id = site ? `${site}:${occurrence}` : newId("report");
    if (this.reportIds.has(id)) return;
    const encoded = JSON.stringify(item);
    const value: unknown = encoded === undefined ? undefined : JSON.parse(encoded);
    this.journal.append({ k: "report", id, item: value, tag });
    this.reportIds.add(id);
    this.reports.push({ item: value, tag });
    if (this.reports.length > 2000) this.reports.splice(0, this.reports.length - 2000);
    for (const chartId of this.dashboards.report(id, value, tag)) this.refreshChart(chartId);
    this.live(`report${tag ? ` (${tag})` : ""}: ${truncate(stringify(value), 300)}`);
    this.notify();
  }

  private refreshChart(id: string): void {
    const artifact = this.artifacts.find((a) => a.id === id && a.kind === "chart");
    const chart = this.dashboards.snapshots().find((d) => d.id === id);
    if (!artifact || !chart) return;
    const version = Number(artifact.version);
    const file = path.join(this.dir, "artifacts", version > 1 ? `${id}.v${version}.md` : `${id}.md`);
    try { fs.writeFileSync(file, renderChart(chart), "utf8"); }
    catch (err) { this.recordWarning(`Could not update chart ${id}: ${errLike(err).message}`); }
  }

  private recordArtifact(entry: Record<string, unknown> & { id: string; version: number }): void {
    const prev = this.artifacts.filter((a) => a.id === entry.id);
    const version = entry.version || (Number(prev[0]?.version ?? 0) + 1);
    const recorded = { ...entry, version };
    this.journal.append(recorded as Parameters<Journal["append"]>[0]);
    this.artifacts = this.artifacts.filter((a) => a.id !== entry.id);
    this.artifacts.push(recorded);
    this.notify();
  }

  // -------------------------------------------------------------------- state

  private lookup(key: string): CacheEntry | undefined {
    return this.journal.get(key) ?? this.importedCache.get(key);
  }

  private killChildren(): void {
    for (const child of this.children) {
      killProcessTree(child);
    }
    this.children.clear();
  }

  private setStatus(status: RunStatus, detail?: string): void {
    this.meta.status = status;
    this.saveMeta();
    this.journal.append({ k: "status", status, detail });
    this.live(`status: ${status}`);
    this.notify();
  }

  saveMeta(): void {
    this.assertWritable();
    const serializedMeta = JSON.stringify(this.meta, null, 2);
    fs.writeFileSync(path.join(this.dir, "meta.json"), serializedMeta, "utf8");
    this.serializedMeta = serializedMeta;
  }

  notify(): void {
    this.events.emit("change");
  }

  /** Rebuild the live view (holes, questions, logs, reports, artifacts) from the journal. */
  private rebuildLiveView(): void {
    this.logTail = [];
    this.reports = [];
    this.artifacts = [];
    const filled = new Set<string>();
    const legacyActivity = this.activity.snapshot(false).agents.length === 0;
    for (const [index, e] of this.journal.all().entries()) {
      if (e.k === "hole_filled") { filled.add(e.id); this.holesPending.delete(e.id); }
      else if (e.k === "hole_open" && !filled.has(e.id)) {
        this.holesPending.set(e.id, { id: e.id, name: e.name, prompt: e.prompt });
      } else if (e.k === "outcome") {
        this.result = e.result;
        this.error = e.error;
      } else if (e.k === "log") {
        this.logTail.push(e.line);
      } else if (e.k === "report") {
        const id = e.id ?? `legacy:${index}`;
        this.reportIds.add(id);
        this.reports.push({ item: e.item, tag: e.tag });
        this.dashboards.report(id, e.item, e.tag);
      } else if (e.k === "chart") {
        this.dashboards.define(e.id, e.spec, e.options);
      } else if (e.k === "artifact") {
        this.artifacts = this.artifacts.filter((a) => a.id !== e.id);
        this.artifacts.push({ id: e.id, kind: e.kind, path: e.path, title: e.title, description: e.description, primary: e.primary, version: e.version });
      } else if (e.k === "phase") {
        this.phaseNames.add(e.name);
      } else if (e.k === "warning") {
        this.warnings.add(e.message);
      } else if ((e.k === "ask" || e.k === "run") && e.phase) {
        this.attributeToPhase(e.k === "ask" ? "asks" : "worldRuns", e.phase);
      }
      if (e.k === "ask" && legacyActivity) this.activity.savedResult({ id: askActivityId(e.key), agent: e.agent, seq: e.seq, phase: e.phase, model: e.model, tokens: e.tokens, cachedTokens: e.cachedTokens }, e.result);
    }
  }

  private graphSnapshot() {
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
        state: waiting.has(n.id) ? "waiting" : active.has(n.id) ? (this.stopped ? "stopped" : "active") : this.phaseNames.has(n.id) ? "settled" : "pending",
        ...(this.phaseStats.get(n.id) ?? { asks: 0, worldRuns: 0 }),
      })),
    };
  }

  snapshot(): Record<string, unknown> {
    const askEntries = this.journal.all().filter((e) => e.k === "ask");
    const tokens = askEntries.reduce((sum, e) => sum + (e.k === "ask" && e.tokens ? e.tokens : 0), 0);
    const cachedTokens = askEntries.reduce((sum, e) => sum + (e.k === "ask" && e.cachedTokens ? e.cachedTokens : 0), 0);
    // per-subagent cost breakdown, in dispatch order
    const agents = new Map<string, { name: string; asks: number; tokens: number; cachedTokens: number; model?: string }>();
    for (const e of askEntries) {
      if (e.k !== "ask") continue;
      const a = agents.get(e.agent) ?? { name: e.agent, asks: 0, tokens: 0, cachedTokens: 0 };
      a.asks++;
      a.tokens += e.tokens ?? 0;
      a.cachedTokens += e.cachedTokens ?? 0;
      if (e.model) a.model = e.model;
      agents.set(e.agent, a);
    }
    return {
      id: this.id,
      name: this.meta.name,
      status: this.meta.status,
      stopReason: this.meta.stopReason,
      createdAt: this.meta.createdAt,
      scriptPath: this.meta.scriptPath,
      workspace: this.meta.workspace,
      readOnly: this.readOnly,
      codexRuntime: this.meta.codexRuntime,
      phaseGraph: this.graphSnapshot(),
      phases: [...this.phaseNames],
      phasesTimeline: [...this.phaseNames].map((name) => ({ name, ...(this.phaseStats.get(name) ?? { asks: 0, worldRuns: 0 }) })),
      agents: [...agents.values()],
      monitor: this.activity.snapshot(this.executing && !this.settled),
      replayedAsks: this.replayedAsks,
      holes: [...this.holesPending.values()].map((h) => ({ id: h.id, name: h.name, prompt: truncate(h.prompt, 2000) })),
      questions: [...this.questionsPending.values()].map((q) => ({ id: q.id, agent: q.agent, question: q.question, evidence: q.evidence ? truncate(q.evidence, 1000) : undefined })),
      log: this.logTail.slice(-30),
      reports: this.reports.slice(-20),
      artifacts: this.artifacts,
      dashboards: this.dashboards.snapshots(),
      warnings: [...this.warnings],
      result: this.result,
      error: this.error,
      tokens,
      cachedTokens,
      budget: this.meta.maxTokens === undefined ? undefined : { cap: this.meta.maxTokens, spent: this.spentTokens() },
      liveLog: path.join(this.dir, "live.log"),
      supersedes: this.meta.supersedes,
      supersededBy: this.meta.supersededBy,
    };
  }

  agentOutput(options: { after?: number; askId?: string; limit?: number } = {}) {
    return this.activity.output(options);
  }

  async waitChange(timeoutMs: number): Promise<void> {
    const events = this.events;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        events.removeListener("change", done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      events.once("change", done);
    });
  }
}

function errLike(err: unknown): Error {
  if (err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string") {
    return err as Error;
  }
  return new Error(stringify(err));
}

/** Build a hardened vm context around any bridge (used by runs and by eval snippets). */
export function realmContext(bridge: Record<string, unknown>): vm.Context {
  const context = vm.createContext({ __wf: bridge });
  vm.runInContext(REALM_BOOTSTRAP, context, { filename: "wf-bootstrap.js" });
  return context;
}

/** Runtime check of a typed ask result against the declared interface's fields. */
export function matchesShape(value: unknown, shape: { required: string[]; optional: string[] } | undefined): boolean {
  if (!shape) return true; // primitives and type aliases: nothing structural to check
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  for (const field of shape.required) {
    if (obj[field] === undefined) return false;
  }
  for (const key of Object.keys(obj)) {
    if (!shape.required.includes(key) && !shape.optional.includes(key)) return false;
  }
  return true;
}

export function serializeError(err: unknown): { name: string; message: string; stack?: string } {
  // duck-typing: an Error thrown inside the vm is not instanceof the host Error
  if (err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string") {
    const e = err as { name?: unknown; message: string; stack?: unknown };
    return {
      name: typeof e.name === "string" && e.name ? e.name : "Error",
      message: e.message,
      stack: typeof e.stack === "string" ? truncate(e.stack, 4000) : undefined,
    };
  }
  return { name: "Error", message: stringify(err) };
}

export function stringify(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

// ---------------------------------------------------------------------- engine

export interface EngineOptions {
  runsRoot?: string;
  legacyRunDirs?: string[];
}

interface RunListEntry {
  id: string;
  meta: RunMeta;
  readOnly: boolean;
}

export class Engine {
  readonly runs = new Map<string, WfRun>();
  private readonly legacyRunDirs: Set<string>;

  constructor(public readonly workspace: string, private readonly options: EngineOptions = {}) {
    this.legacyRunDirs = new Set(options.legacyRunDirs ?? []);
  }

  runsDir(): string {
    return this.options.runsRoot ?? path.join(this.workspace, ".codex-workflow", "runs");
  }

  includeWorkspaceHistory(workspace: string): void {
    const dir = path.join(workspace, ".codex-workflow", "runs");
    if (path.resolve(dir) !== path.resolve(this.runsDir())) this.legacyRunDirs.add(dir);
  }

  createRun(opts: {
    name: string;
    script: string;
    workspace?: string;
    maxConcurrency?: number;
    maxTokens?: number;
    model?: string;
    sandbox?: "read-only" | "workspace-write" | "danger-full-access";
    args?: Record<string, unknown>;
    autoStart?: boolean;
  }): WfRun {
    const id = newId("wf");
    const dir = path.join(this.runsDir(), id);
    fs.mkdirSync(dir, { recursive: true });
    const scriptPath = path.join(dir, "script.ts");
    fs.writeFileSync(scriptPath, opts.script, "utf8");
    const meta: RunMeta = {
      id,
      name: opts.name,
      status: "awaiting_confirmation",
      createdAt: new Date().toISOString(),
      workspace: opts.workspace ?? this.workspace,
      scriptPath,
      maxConcurrency: opts.maxConcurrency ?? 4,
      maxTokens: opts.maxTokens,
      model: opts.model,
      sandbox: opts.sandbox ?? "workspace-write",
      args: opts.args ?? {},
    };
    const run = new WfRun({ dir, meta });
    run.saveMeta();
    this.runs.set(id, run);
    if (opts.autoStart) void run.startExecution();
    return run;
  }

  amendRun(
    old: WfRun,
    opts: { script?: string; name?: string; maxConcurrency?: number; maxTokens?: number; model?: string; sandbox?: "read-only" | "workspace-write" | "danger-full-access" },
  ): WfRun {
    old.assertWritable();
    const id = newId("wf");
    const dir = path.join(this.runsDir(), id);
    fs.mkdirSync(dir, { recursive: true });
    const scriptPath = path.join(dir, "script.ts");
    const script = opts.script ?? fs.readFileSync(old.meta.scriptPath, "utf8");
    fs.writeFileSync(scriptPath, script, "utf8");
    const meta: RunMeta = {
      id,
      name: opts.name ?? old.meta.name,
      status: "awaiting_confirmation",
      createdAt: new Date().toISOString(),
      workspace: old.meta.workspace,
      scriptPath,
      maxConcurrency: opts.maxConcurrency ?? old.meta.maxConcurrency,
      maxTokens: opts.maxTokens ?? old.meta.maxTokens,
      model: opts.model ?? old.meta.model,
      sandbox: opts.sandbox ?? old.meta.sandbox,
      args: old.meta.args,
      supersedes: old.id,
    };
    const imported = new Map<string, CacheEntry>(Journal.loadCache(old.dir));
    const run = new WfRun({ dir, meta, importedCache: imported });
    run.saveMeta();
    this.runs.set(id, run);
    old.supersede(id);
    void run.startExecution();
    return run;
  }

  getRun(id: string): WfRun {
    if (!RUN_ID.test(id)) throw new Error(`no workflow run "${id}": invalid run id`);
    const local = this.runs.get(id);
    if (local?.isLive()) return local;
    const runsDir = this.runsDir();
    for (const root of [runsDir, ...this.legacyRunDirs]) {
      const dir = path.join(root, id);
      const file = path.join(dir, "meta.json");
      if (!fs.existsSync(file)) continue;
      const serializedMeta = fs.readFileSync(file, "utf8");
      if (local?.matchesStoredState(dir, serializedMeta)) return local;
      const meta = JSON.parse(serializedMeta) as RunMeta;
      local?.journal.close();
      this.runs.delete(id);
      return new WfRun({
        dir, meta, serializedMeta,
        readOnly: path.resolve(root) !== path.resolve(runsDir),
        onStart: (run) => {
          if (this.runs.get(id)?.isLive()) throw new Error(`run ${id} is already executing`);
          this.runs.set(id, run);
        },
      });
    }
    throw new Error(`no workflow run "${id}" in the run store`);
  }

  listRuns(): RunListEntry[] {
    const out: RunListEntry[] = [];
    const seen = new Set<string>();
    const runsDir = this.runsDir();
    for (const root of [runsDir, ...this.legacyRunDirs]) {
      if (!fs.existsSync(root)) continue;
      const readOnly = path.resolve(root) !== path.resolve(runsDir);
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const id = entry.name;
        if (!entry.isDirectory() || !RUN_ID.test(id) || seen.has(id)) continue;
        const file = path.join(root, id, "meta.json");
        if (!fs.existsSync(file)) continue;
        seen.add(id);
        try {
          const meta = JSON.parse(fs.readFileSync(file, "utf8")) as RunMeta;
          if (typeof meta?.createdAt === "string") out.push({ id, meta, readOnly });
        } catch {
          // unreadable run dir: skip
        }
      }
    }
    return out.sort((a, b) => (a.meta.createdAt < b.meta.createdAt ? 1 : -1));
  }
}
