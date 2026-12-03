import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { EventEmitter } from "node:events";
import { compileWorkflow, formatDiagnostics } from "./compiler.js";
import { buildExecSource, spliceHoleFills } from "./transform.js";
import { Journal } from "./journal.js";
import * as world from "./world.js";
import { codexAsk, parseEscalation } from "./subagent.js";
import { Deferred, Pool, extractJson, newId, sha256, shortHash, truncate } from "./util.js";
const activeExecutions = new Set();
function attributeUnhandledRejection(reason) {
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
export function __testUnhandledRejection(reason) {
    attributeUnhandledRejection(reason);
}
export class WfRun {
    events = new EventEmitter();
    id;
    dir;
    meta;
    journal;
    importedCache = new Map();
    compile;
    executing = false;
    settled = false;
    mainPending = false;
    opSeq = 0;
    pendingOps = new Map();
    askPool;
    agentNames = new Set();
    anonCounter = 0;
    phaseSeq = 0;
    phaseNames = new Set();
    children = new Set();
    channels = new Set();
    questionSeq = 0;
    /** The vm context realm's Symbol.asyncIterator, captured when the execution context is built. */
    ctxAsyncIterator;
    /** Resolved by finish(); lets startExecution give up on a main promise that can never settle. */
    abandonedSignal = new Deferred();
    // live view, rebuilt from the journal when loading a run from disk
    holesPending = new Map();
    questionsPending = new Map();
    logTail = [];
    reports = [];
    artifacts = [];
    replayedAsks = 0;
    result;
    error;
    isLive() {
        return this.executing && !this.settled && this.mainPending;
    }
    constructor(opts) {
        this.id = opts.meta.id;
        this.dir = opts.dir;
        this.meta = opts.meta;
        this.askPool = new Pool(opts.meta.maxConcurrency);
        this.journal = new Journal(opts.dir);
        if (opts.importedCache)
            this.importedCache = opts.importedCache;
        this.rebuildLiveView();
        this.events.setMaxListeners(50);
    }
    static load(dir) {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
        return new WfRun({ dir, meta });
    }
    // ---------------------------------------------------------------- lifecycle
    async startExecution() {
        if (this.executing)
            throw new Error(`run ${this.id} is already executing`);
        this.executing = true;
        this.stopped = false;
        this.settled = false;
        this.abandonedSignal = new Deferred();
        this.mainPending = false;
        this.pendingOps.clear();
        this.holesPending.clear();
        this.questionsPending.clear();
        this.channels.clear();
        this.agentNames.clear();
        this.anonCounter = 0;
        this.phaseSeq = 0;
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
        const sandbox = this.buildSandbox();
        const context = vm.createContext(sandbox);
        this.ctxAsyncIterator = vm.runInContext("Symbol.asyncIterator", context);
        try {
            const script = new vm.Script(execJs, { filename: this.meta.scriptPath });
            const main = script.runInContext(context);
            this.mainPending = true;
            main.catch(() => undefined); // post-abandonment rejections must not kill the host
            const raced = await Promise.race([
                main.then((v) => ({ settled: true, value: v }), (e) => ({ settled: true, error: e })),
                this.abandonedSignal.promise.then(() => ({ settled: false })),
            ]);
            if (!raced.settled)
                return; // finish() already recorded the outcome
            if ("error" in raced)
                this.failRun(serializeError(raced.error));
            else
                this.settleSuccess(raced.value);
        }
        catch (err) {
            this.failRun(serializeError(err));
        }
    }
    settleSuccess(result) {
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
    failRun(error) {
        this.mainPending = false;
        if (this.stopped) {
            this.finish("stopped");
            return;
        }
        this.error = error;
        this.finish("errored");
    }
    finish(status) {
        this.executing = false;
        this.settled = true;
        this.killChildren();
        activeExecutions.delete(this);
        this.meta.status = status;
        this.saveMeta();
        this.journal.append({
            k: "status",
            status,
            detail: status === "completed" || status === "waiting_holes" ? undefined : this.error ? stringify(this.error) : this.meta.stopReason,
        });
        this.live(status === "completed"
            ? `status: completed — ${truncate(stringify(this.result), 300)}`
            : status === "errored"
                ? `status: errored — ${truncate(stringify(this.error), 300)}`
                : `status: ${status}${this.meta.stopReason ? ` (${this.meta.stopReason})` : ""}`);
        this.abandonedSignal.resolve();
        this.notify();
    }
    stopped = false;
    stop(reason) {
        if (["completed", "errored", "superseded", "stopped"].includes(this.meta.status))
            return;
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
                for (const w of ch.waiters)
                    w.resolve({ value: undefined, done: true });
                ch.waiters = [];
            }
        }
        if (!this.executing) {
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
        if (this.executing)
            throw new Error(`run ${this.id} is executing in this process`);
        // "running" here means the process that owned it exited (interrupted): that is resumable
        if (this.meta.status !== "stopped" && this.meta.status !== "running") {
            throw new Error(`run ${this.id} is ${this.meta.status}; only a stopped or interrupted run resumes (an errored run needs workflow_amend, a completed one another amendment)`);
        }
        this.stopped = false;
        this.meta.stopReason = undefined;
        void this.startExecution();
    }
    fillHole(holeName, fillText) {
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
        if (this.meta.status === "stopped")
            return { ok: true, restarted: false };
        // abandon the parked execution and replay: settled steps come from the journal at no cost
        this.stopped = true;
        this.killChildren();
        void this.startExecution();
        return { ok: true, restarted: true };
    }
    answerQuestion(questionId, answer) {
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
    supersede(successorId) {
        this.stop("superseded");
        this.meta.status = "superseded";
        this.meta.supersededBy = successorId;
        this.saveMeta();
        this.journal.append({ k: "status", status: "superseded", detail: successorId });
        this.notify();
    }
    // ------------------------------------------------------------------ sandbox
    buildSandbox() {
        const sandbox = {
            phase: (name) => {
                this.journal.append({ k: "phase", name, seq: this.phaseSeq++ });
                if (this.phaseNames.size < 200)
                    this.phaseNames.add(name);
                this.live(`phase: ${name}`);
            },
            log: (...values) => {
                const line = values.map((v) => (typeof v === "string" ? v : stringify(v))).join(" ");
                this.journal.append({ k: "log", line });
                this.logTail.push(line);
                if (this.logTail.length > 400)
                    this.logTail.splice(0, this.logTail.length - 400);
                this.live(line);
            },
            report: (item, tag) => {
                this.journal.append({ k: "report", item, tag });
                this.reports.push({ item, tag });
                if (this.reports.length > 2000)
                    this.reports.splice(0, this.reports.length - 2000);
                this.live(`report${tag ? ` (${tag})` : ""}: ${truncate(stringify(item), 300)}`);
            },
            agent: (name, opts) => this.makeAgent(name, opts),
            hole: (name, prompt, body) => this.makeHole(name, prompt, body),
            channel: (name) => this.makeChannel(name),
            future: (fn) => Promise.resolve().then(fn),
            artifact: {
                file: (id, p, o) => this.artifactFile(id, p, o),
                markdown: (id, content, o) => this.artifactMarkdown(id, content, o),
            },
            run: { id: this.id, resumedFrom: this.meta.supersedes },
            args: this.meta.args,
            world: {
                run: (cmd, args, o) => this.worldRun(cmd, args ?? [], o),
            },
            files: {
                glob: (pattern) => this.cachedRead(`f|glob|${pattern}`, `files.glob ${pattern}`, () => world.globFiles(this.meta.workspace, pattern), (result) => ({ k: "glob", key: `f|glob|${pattern}`, pattern, result: result })),
                read: (file, o) => this.cachedRead(`f|read|${file}|${o?.maxBytes ?? "d"}`, `files.read ${file}`, () => world.readFileCapped(this.meta.workspace, file, o?.maxBytes), (result) => ({ k: "read", key: `f|read|${file}|${o?.maxBytes ?? "d"}`, file, result: result })),
                grep: (pattern, glob, o) => this.cachedRead(`f|grep|${pattern}|${glob}|${o?.maxResults ?? "d"}`, `files.grep ${pattern}`, () => world.grepFiles(this.meta.workspace, pattern, glob, o?.maxResults), (result) => ({ k: "grep", key: `f|grep|${pattern}|${glob}|${o?.maxResults ?? "d"}`, pattern, glob, result: result })),
            },
            git: {
                changedFiles: (base) => this.cachedRead(`g|git|${base ?? ""}`, `git.changedFiles`, () => world.gitChangedFiles(this.meta.workspace, base), (result) => ({ k: "git", key: `g|git|${base ?? ""}`, base, result: result })),
            },
        };
        // determinism: no clock, no randomness, no direct filesystem
        sandbox.Date = undefined;
        sandbox.Math = Object.freeze({ ...Math, random: undefined });
        return sandbox;
    }
    makeAgent(name, opts) {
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
        }
        let seq = 0;
        let sessionId;
        return {
            ask: (prompt, typeName) => {
                if (typeof prompt !== "string" || prompt.length === 0) {
                    return Promise.reject(new Error(`ask() needs a non-empty prompt`));
                }
                const key = `a|${agentName}|${++seq}|${sha256(JSON.stringify([prompt, opts?.system ?? "", opts?.model ?? "", typeName ?? ""]))}`;
                const cached = this.lookup(key);
                if (cached && cached.k === "ask") {
                    this.replayedAsks++;
                    if (cached.sessionId)
                        sessionId = cached.sessionId;
                    return Promise.resolve(cached.result);
                }
                return this.facadeOp(`ask ${agentName}#${seq}`, (resolve, reject) => {
                    void this.askPool
                        .run(async () => {
                        try {
                            // an unanswered escalation from a previous execution of this script
                            // re-parks instead of re-dispatching: the subagent already asked once
                            const reopened = this.unansweredQuestionFor(key);
                            let first;
                            let escalated;
                            let text;
                            if (reopened) {
                                const answer = await this.reparkQuestion(reopened);
                                escalated = { question: reopened.question, evidence: reopened.evidence, answer };
                                first = { text: answer };
                                text = answer;
                            }
                            else {
                                first = await this.dispatchAsk(agentName, prompt, typeName, opts, sessionId);
                                text = first.text;
                                sessionId = first.sessionId ?? sessionId;
                                const esc = parseEscalation(text);
                                if (esc) {
                                    escalated = { ...esc, answer: await this.parkQuestion(key, agentName, esc) };
                                    text = escalated.answer;
                                }
                            }
                            if (!escalated && typeName && this.compile?.typeText[typeName]) {
                                let parsed = extractJson(text);
                                if (parsed === undefined) {
                                    const retry = await this.dispatchAsk(agentName, `Task (again): ${prompt.slice(0, 400)}\n\nYour previous reply was not valid JSON for the required type. Reply again with ONLY the JSON, no prose, no fences.`, typeName, opts, sessionId);
                                    text = retry.text;
                                    sessionId = retry.sessionId ?? sessionId;
                                    parsed = extractJson(text);
                                }
                                if (parsed === undefined) {
                                    reject(new Error(`subagent "${agentName}" (ask #${seq}) never produced JSON for type ${typeName}; last reply: ${truncate(text, 800)}`));
                                    return;
                                }
                                this.journal.append({
                                    k: "ask",
                                    key,
                                    agent: agentName,
                                    seq,
                                    prompt,
                                    typeName,
                                    result: parsed,
                                    sessionId,
                                    tokens: first.tokens,
                                    cachedTokens: first.cachedTokens,
                                    escalated,
                                });
                                this.live(`ask ${agentName}#${seq} settled${first.tokens ? ` (${first.tokens} tokens${first.cachedTokens ? `, ${first.cachedTokens} cached` : ""})` : ""}`);
                                resolve(parsed);
                                return;
                            }
                            this.journal.append({
                                k: "ask",
                                key,
                                agent: agentName,
                                seq,
                                prompt,
                                typeName,
                                result: text,
                                sessionId,
                                tokens: first.tokens,
                                cachedTokens: first.cachedTokens,
                                escalated,
                            });
                            this.live(`ask ${agentName}#${seq} settled${first.tokens ? ` (${first.tokens} tokens${first.cachedTokens ? `, ${first.cachedTokens} cached` : ""})` : ""}`);
                            resolve(text);
                        }
                        catch (err) {
                            reject(errLike(err));
                        }
                    })
                        .catch(() => undefined);
                });
            },
        };
    }
    async dispatchAsk(agent, prompt, typeName, opts, sessionId) {
        const res = await codexAsk({
            cwd: this.meta.workspace,
            prompt,
            system: opts?.system,
            model: opts?.model ?? this.meta.model,
            sandbox: this.meta.sandbox,
            typeText: typeName ? this.compile?.typeText[typeName] : undefined,
            resumeSessionId: sessionId,
        }, (child) => {
            this.children.add(child);
            child.on("close", () => this.children.delete(child));
        });
        return res;
    }
    parkQuestion(key, agent, esc) {
        const id = `dwfq-${newId("q")}`;
        this.questionSeq++;
        const deferred = new Deferred();
        this.questionsPending.set(id, { id, agent, question: esc.question, evidence: esc.evidence, key, deferred });
        this.journal.append({ k: "question", id, agent, question: esc.question, evidence: esc.evidence, key });
        this.live(`question ${id} from ${agent}: ${truncate(esc.question, 300)}`);
        this.notify();
        return deferred.promise;
    }
    /** An escalation this ask parked earlier that was never answered (a process restart in between). */
    unansweredQuestionFor(key) {
        const answered = new Set();
        let found;
        for (const e of this.journal.all()) {
            if (e.k === "question_answer")
                answered.add(e.id);
            else if (e.k === "question" && e.key === key)
                found = { id: e.id, agent: e.agent, question: e.question, evidence: e.evidence, key: e.key };
        }
        return found && !answered.has(found.id) ? found : undefined;
    }
    /** Re-register an unanswered journaled question under its original id and wait again. */
    reparkQuestion(q) {
        const deferred = new Deferred();
        this.questionsPending.set(q.id, { ...q, deferred });
        this.live(`question ${q.id} re-parked after restart: ${truncate(q.question, 300)}`);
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
    makeHole(name, prompt, body) {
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
        const deferred = new Deferred();
        // the hole parks this branch forever in this execution; a fill replays the run
        return deferred.promise;
    }
    makeChannel(name) {
        const channel = {
            name,
            closed: false,
            queue: [],
            waiters: [],
            send: (item) => {
                if (channel.closed)
                    throw new Error(`send() on closed channel "${name}"`);
                const waiter = channel.waiters.shift();
                if (waiter)
                    waiter.resolve({ value: item, done: false });
                else
                    channel.queue.push(item);
            },
            close: () => {
                if (channel.closed)
                    return;
                channel.closed = true;
                for (const w of channel.waiters)
                    w.resolve({ value: undefined, done: true });
                channel.waiters = [];
            },
        };
        this.channels.add(channel);
        const iterator = {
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
        // the script's `for await` looks the method up with the context realm's symbol
        const asyncIterator = (this.ctxAsyncIterator ?? Symbol.asyncIterator);
        return new Proxy(channel, {
            get(target, prop, receiver) {
                if (prop === asyncIterator)
                    return () => iterator;
                return Reflect.get(target, prop, receiver);
            },
        });
    }
    worldRun(cmd, args, o) {
        const key = `w|${cmd}|${sha256(JSON.stringify(args))}|${o?.cwd ?? "."}`;
        const cached = this.lookup(key);
        if (cached && cached.k === "run") {
            const r = cached.result;
            if (r && r.__error)
                return Promise.reject(new world.WorldError(r.__error.code, r.__error.message));
            return Promise.resolve(cached.result);
        }
        return this.facadeOp(`world.run ${cmd}`, (resolve, reject) => {
            world
                .runCommand(path.resolve(this.meta.workspace, o?.cwd ?? "."), cmd, args, o)
                .then((result) => {
                this.journal.append({ k: "run", key, cmd, args, result });
                this.live(`world.run ${cmd} ${args.join(" ").slice(0, 80)} → exit ${result.exitCode}`);
                resolve(result);
            })
                .catch((err) => {
                const we = err;
                if (we && typeof we === "object" && "code" in we) {
                    this.journal.append({
                        k: "run",
                        key,
                        cmd,
                        args,
                        result: { exitCode: -1, stdout: "", stderr: "", __error: { code: we.code, message: we.message } },
                    });
                }
                reject(err);
            });
        });
    }
    cachedRead(key, label, compute, toEntry) {
        const cached = this.lookup(key);
        if (cached) {
            const r = cached.result;
            if (r && typeof r === "object" && r.__error) {
                return Promise.reject(new world.WorldError(r.__error.code, r.__error.message));
            }
            return Promise.resolve(cached.result);
        }
        return this.facadeOp(label, (resolve, reject) => {
            try {
                const result = compute();
                this.journal.append(toEntry(result));
                resolve(result);
            }
            catch (err) {
                const we = err;
                if (we && typeof we === "object" && "code" in we) {
                    this.journal.append(toEntry({ __error: { code: we.code, message: we.message } }));
                }
                reject(err);
            }
        });
    }
    facadeOp(label, run) {
        const opId = ++this.opSeq;
        if (!this.executing || this.stopped) {
            return Promise.reject(new Error(`the run is no longer executing; ${label} was refused`));
        }
        this.pendingOps.set(opId, { label });
        const promise = new Promise((resolve, reject) => {
            run((v) => {
                this.pendingOps.delete(opId);
                resolve(v);
                this.scheduleSettlementCheck();
            }, (e) => {
                this.pendingOps.delete(opId);
                reject(e);
                this.scheduleSettlementCheck();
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
                const version = 1 + this.artifacts.filter((a) => a.id === id).length;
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
    recordArtifact(entry) {
        const prev = this.artifacts.filter((a) => a.id === entry.id);
        this.journal.append(entry);
        this.artifacts = this.artifacts.filter((a) => a.id !== entry.id);
        this.artifacts.push({ ...entry, version: prev.length + 1 });
        this.notify();
    }
    // -------------------------------------------------------------------- state
    lookup(key) {
        return this.journal.get(key) ?? this.importedCache.get(key);
    }
    killChildren() {
        for (const child of this.children) {
            try {
                child.kill("SIGKILL");
            }
            catch {
                // already gone
            }
        }
        this.children.clear();
    }
    setStatus(status) {
        this.meta.status = status;
        this.saveMeta();
        this.journal.append({ k: "status", status });
        this.live(`status: ${status}`);
        this.notify();
    }
    saveMeta() {
        fs.writeFileSync(path.join(this.dir, "meta.json"), JSON.stringify(this.meta, null, 2), "utf8");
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
        for (const e of this.journal.all()) {
            if (e.k === "hole_filled")
                filled.add(e.id);
            else if (e.k === "hole_open" && !filled.has(e.id)) {
                this.holesPending.set(e.id, { id: e.id, name: e.name, prompt: e.prompt });
            }
            else if (e.k === "log") {
                this.logTail.push(e.line);
            }
            else if (e.k === "report") {
                this.reports.push({ item: e.item, tag: e.tag });
            }
            else if (e.k === "artifact") {
                this.artifacts = this.artifacts.filter((a) => a.id !== e.id);
                this.artifacts.push({ id: e.id, kind: e.kind, path: e.path, title: e.title, description: e.description, primary: e.primary, version: e.version });
            }
            else if (e.k === "phase") {
                this.phaseNames.add(e.name);
            }
        }
    }
    snapshot() {
        const askEntries = this.journal.all().filter((e) => e.k === "ask");
        const tokens = askEntries.reduce((sum, e) => sum + (e.k === "ask" && e.tokens ? e.tokens : 0), 0);
        const cachedTokens = askEntries.reduce((sum, e) => sum + (e.k === "ask" && e.cachedTokens ? e.cachedTokens : 0), 0);
        return {
            id: this.id,
            name: this.meta.name,
            status: this.meta.status,
            stopReason: this.meta.stopReason,
            createdAt: this.meta.createdAt,
            scriptPath: this.meta.scriptPath,
            phases: [...this.phaseNames],
            replayedAsks: this.replayedAsks,
            holes: [...this.holesPending.values()].map((h) => ({ id: h.id, name: h.name, prompt: truncate(h.prompt, 2000) })),
            questions: [...this.questionsPending.values()].map((q) => ({ id: q.id, agent: q.agent, question: q.question, evidence: q.evidence ? truncate(q.evidence, 1000) : undefined })),
            log: this.logTail.slice(-30),
            reports: this.reports.slice(-20),
            artifacts: this.artifacts,
            result: this.result,
            error: this.error,
            tokens,
            cachedTokens,
            liveLog: path.join(this.dir, "live.log"),
            supersedes: this.meta.supersedes,
            supersededBy: this.meta.supersededBy,
        };
    }
    async waitChange(timeoutMs) {
        const events = this.events;
        await new Promise((resolve) => {
            const done = () => {
                clearTimeout(timer);
                events.removeListener("change", done);
                resolve();
            };
            const timer = setTimeout(done, timeoutMs);
            events.once("change", done);
        });
    }
}
function errLike(err) {
    if (err && typeof err === "object" && typeof err.message === "string") {
        return err;
    }
    return new Error(stringify(err));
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
// ---------------------------------------------------------------------- engine
export class Engine {
    workspace;
    runs = new Map();
    constructor(workspace) {
        this.workspace = workspace;
    }
    runsDir() {
        return path.join(this.workspace, ".codex-workflow", "runs");
    }
    createRun(opts) {
        const id = newId("wf");
        const dir = path.join(this.runsDir(), id);
        fs.mkdirSync(dir, { recursive: true });
        const scriptPath = path.join(dir, "script.ts");
        fs.writeFileSync(scriptPath, opts.script, "utf8");
        const meta = {
            id,
            name: opts.name,
            status: "awaiting_confirmation",
            createdAt: new Date().toISOString(),
            workspace: this.workspace,
            scriptPath,
            maxConcurrency: opts.maxConcurrency ?? 4,
            model: opts.model,
            sandbox: opts.sandbox ?? "workspace-write",
            args: opts.args ?? {},
        };
        const run = new WfRun({ dir, meta });
        this.runs.set(id, run);
        if (opts.autoStart)
            void run.startExecution();
        return run;
    }
    amendRun(old, opts) {
        const id = newId("wf");
        const dir = path.join(this.runsDir(), id);
        fs.mkdirSync(dir, { recursive: true });
        const scriptPath = path.join(dir, "script.ts");
        const script = opts.script ?? fs.readFileSync(old.meta.scriptPath, "utf8");
        fs.writeFileSync(scriptPath, script, "utf8");
        const meta = {
            id,
            name: opts.name ?? old.meta.name,
            status: "awaiting_confirmation",
            createdAt: new Date().toISOString(),
            workspace: this.workspace,
            scriptPath,
            maxConcurrency: opts.maxConcurrency ?? old.meta.maxConcurrency,
            model: opts.model ?? old.meta.model,
            sandbox: opts.sandbox ?? old.meta.sandbox,
            args: old.meta.args,
            supersedes: old.id,
        };
        const imported = new Map(Journal.loadCache(old.dir));
        const run = new WfRun({ dir, meta, importedCache: imported });
        this.runs.set(id, run);
        old.supersede(id);
        void run.startExecution();
        return run;
    }
    getRun(id) {
        const live = this.runs.get(id);
        if (live)
            return live;
        const dir = path.join(this.runsDir(), id);
        if (!fs.existsSync(path.join(dir, "meta.json"))) {
            throw new Error(`no workflow run "${id}" in this workspace`);
        }
        const run = WfRun.load(dir);
        this.runs.set(id, run);
        return run;
    }
    listRuns() {
        const out = [];
        if (fs.existsSync(this.runsDir())) {
            for (const entry of fs.readdirSync(this.runsDir(), { withFileTypes: true })) {
                if (!entry.isDirectory())
                    continue;
                try {
                    out.push(this.getRun(entry.name));
                }
                catch {
                    // unreadable run dir: skip
                }
            }
        }
        return out.sort((a, b) => (a.meta.createdAt < b.meta.createdAt ? 1 : -1));
    }
}
