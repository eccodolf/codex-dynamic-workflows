import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import spawn from "cross-spawn";
import { hasNonlinearFlow, LINEAR_WORKFLOW } from "./compiler.js";
import { Engine, executionState } from "./engine.js";
import { storageOptions } from "./storage.js";
import { Store } from "./store.js";
import { sha256, writeFileAtomic } from "./util.js";
const ALIAS = /^[a-z0-9][a-z0-9._-]{0,62}$/i;
const DIGEST = /^[0-9a-f]{64}$/;
const REQUEST_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const MAX_INPUT = 32_768;
const MAX_RESULT = 65_536;
const RUN_TIMEOUT_MS = 15 * 60_000;
const POLICY = { sandbox: "read-only", worldCommands: "deny", maxConcurrency: 4, maxTokens: 100_000 };
const STRING = { type: "string" };
class RemoteError extends Error {
}
function record(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
function validateRequest(value) {
    if (!record(value) || value.version !== 1 || typeof value.job !== "string" || !ALIAS.test(value.job)) {
        throw new RemoteError("Expected a version 1 remote request with a job alias.");
    }
    const { op, job, args, confirmation, requestId } = value;
    if (op !== "prepare" && op !== "run" && op !== "status")
        throw new RemoteError("Invalid remote operation.");
    const fields = ["version", "op", "job",
        ...(op !== "status" ? ["args"] : []),
        ...(op !== "prepare" ? ["requestId"] : []),
        ...(op === "run" ? ["confirmation"] : [])];
    if (Object.keys(value).some((key) => !fields.includes(key)))
        throw new RemoteError("Unexpected remote request field.");
    if (args !== undefined && !record(args))
        throw new RemoteError("Remote arguments must be a JSON object.");
    if (op !== "prepare" && (typeof requestId !== "string" || !REQUEST_ID.test(requestId))) {
        throw new RemoteError("A lowercase UUID request ID is required.");
    }
    if (op === "run" && (typeof confirmation !== "string" || !DIGEST.test(confirmation))) {
        throw new RemoteError("A confirmation digest from remote prepare is required.");
    }
    return { op, job, args: args ?? {}, requestId: requestId, confirmation };
}
function loadJob(job) {
    const file = process.env.CODEX_WF_REMOTE_CONFIG;
    let config;
    try {
        if (!file || !path.isAbsolute(file))
            throw new Error();
        config = JSON.parse(fs.readFileSync(file, "utf8"));
    }
    catch {
        throw new RemoteError("Worker configuration must be a readable JSON file at an absolute CODEX_WF_REMOTE_CONFIG path.");
    }
    if (!record(config) || config.version !== 1 || !record(config.jobs))
        throw new RemoteError("Invalid worker configuration.");
    if (!Object.hasOwn(config.jobs, job))
        throw new RemoteError("Remote job is not enabled.");
    const entry = config.jobs[job];
    if (!record(entry) || typeof entry.workspace !== "string" || !path.isAbsolute(entry.workspace) ||
        typeof entry.workflow !== "string" || typeof entry.scriptDigest !== "string" || !DIGEST.test(entry.scriptDigest)) {
        throw new RemoteError("Invalid remote job configuration.");
    }
    return { workspace: path.resolve(entry.workspace), workflow: entry.workflow, scriptDigest: entry.scriptDigest };
}
function runStatus(job, requestId, run) {
    const oversized = run.result !== undefined && Buffer.byteLength(JSON.stringify(run.result)) > MAX_RESULT;
    return {
        version: 1, job, requestId, runId: run.id, status: run.meta.status,
        execution: executionState(run.dir, run.meta.status, run.isLive(), run.readOnly),
        pendingHoles: run.holesPending.size,
        stopReason: run.meta.stopReason === "remote_interaction_required" || run.meta.stopReason === "remote_timeout"
            ? run.meta.stopReason : undefined,
        result: oversized ? undefined : run.result,
        resultOmitted: oversized || undefined,
    };
}
async function handleRemote(input, pluginRoot) {
    const { op, job, args, requestId, confirmation } = validateRequest(input);
    const target = loadJob(job);
    const options = storageOptions(target.workspace, pluginRoot);
    const engine = new Engine(target.workspace, { runsRoot: options.runsRoot });
    const receiptDir = path.join(path.dirname(engine.runsDir()), "remote-requests", sha256(job), requestId ?? "");
    const claimFile = path.join(receiptDir, "request.json");
    const runFile = path.join(receiptDir, "run-id");
    const reserved = { version: 1, job, requestId, status: "reserved" };
    const currentClaim = () => {
        if (!fs.existsSync(receiptDir))
            throw new RemoteError("Unknown remote request.");
        if (!fs.existsSync(claimFile))
            return undefined;
        const claim = JSON.parse(fs.readFileSync(claimFile, "utf8"));
        if (claim.workspace !== target.workspace || claim.workflow !== target.workflow) {
            throw new RemoteError("Remote request no longer belongs to this job.");
        }
        return claim;
    };
    const status = (claim) => {
        if (!claim)
            return reserved;
        if (!fs.existsSync(runFile))
            return reserved;
        const run = engine.getRun(fs.readFileSync(runFile, "utf8"));
        if (run.meta.workspace !== claim.canonicalWorkspace || run.meta.savedWorkflow?.name !== claim.workflow) {
            throw new RemoteError("Remote request no longer belongs to this job.");
        }
        return runStatus(job, requestId, run);
    };
    if (op === "status")
        return status(currentClaim());
    const requestDigest = sha256(JSON.stringify([confirmation, args]));
    const repeat = () => {
        const claim = currentClaim();
        if (claim && claim.requestDigest !== requestDigest)
            throw new RemoteError("Remote request ID is already bound to another plan.");
        return status(claim);
    };
    if (op === "run" && fs.existsSync(receiptDir))
        return repeat();
    let canonicalWorkspace;
    try {
        canonicalWorkspace = fs.realpathSync(target.workspace);
        if (!fs.statSync(canonicalWorkspace).isDirectory())
            throw new Error();
    }
    catch {
        throw new RemoteError("Configured remote workspace is unavailable.");
    }
    const store = new Store(canonicalWorkspace);
    let selected;
    try {
        selected = store.get(target.workflow, "project");
    }
    catch {
        throw new RemoteError("The pinned project workflow is unavailable.");
    }
    if (sha256(selected.script) !== target.scriptDigest)
        throw new RemoteError("The saved script changed from its pinned digest.");
    if (!hasNonlinearFlow(selected.script))
        throw new RemoteError(LINEAR_WORKFLOW);
    let normalized;
    try {
        normalized = store.validateArgs(selected, args);
    }
    catch (error) {
        throw new RemoteError(error.message);
    }
    const { id, revision, name, scope } = selected;
    const plan = {
        version: 1, job, workspaceDigest: sha256(canonicalWorkspace), savedWorkflow: { id, revision, name, scope },
        scriptDigest: target.scriptDigest, args: normalized, ...POLICY, timeoutMs: RUN_TIMEOUT_MS,
    };
    const approved = sha256(JSON.stringify(plan));
    if (op === "prepare")
        return { plan, confirmation: approved };
    if (confirmation !== approved)
        throw new RemoteError("Plan changed or confirmation does not match. Run remote prepare again.");
    fs.mkdirSync(path.dirname(receiptDir), { recursive: true, mode: 0o700 });
    try {
        fs.mkdirSync(receiptDir, { mode: 0o700 });
    }
    catch (error) {
        if (error.code !== "EEXIST")
            throw error;
        return repeat();
    }
    // An incomplete reservation stays visible instead of silently starting a second run.
    const claim = { workspace: target.workspace, canonicalWorkspace, workflow: target.workflow, requestDigest };
    writeFileAtomic(claimFile, JSON.stringify(claim));
    const run = engine.createRun({
        name, workspace: canonicalWorkspace, script: selected.script, args: normalized, savedWorkflow: plan.savedWorkflow, ...POLICY,
    });
    writeFileAtomic(runFile, run.id);
    const timeout = setTimeout(() => run.stop("remote_timeout"), RUN_TIMEOUT_MS);
    // shortcut: stop on an interactive question until remote replies are supported.
    const questions = setInterval(() => {
        if (run.questionsPending.size)
            run.stop("remote_interaction_required");
    }, 100);
    try {
        await run.startExecution();
    }
    finally {
        clearTimeout(timeout);
        clearInterval(questions);
        run.journal.close();
    }
    return runStatus(job, requestId, run);
}
function parseJson(text) {
    try {
        return JSON.parse(text);
    }
    catch {
        throw new RemoteError("Expected one JSON remote request.");
    }
}
export async function remoteWorker(pluginRoot) {
    try {
        if (process.argv.length !== 3)
            throw new RemoteError("remote-worker accepts a single request on stdin.");
        const chunks = [];
        let bytes = 0;
        const timeout = setTimeout(() => process.stdin.destroy(new RemoteError("Remote request timed out.")), 10_000);
        try {
            for await (const chunk of process.stdin) {
                bytes += chunk.length;
                if (bytes > MAX_INPUT)
                    throw new RemoteError("Remote request exceeds 32 KiB.");
                chunks.push(chunk);
            }
        }
        finally {
            clearTimeout(timeout);
        }
        console.log(JSON.stringify(await handleRemote(parseJson(Buffer.concat(chunks).toString("utf8")), pluginRoot)));
    }
    catch (error) {
        console.log(JSON.stringify({ version: 1, error: error instanceof RemoteError ? error.message : "Worker operation failed. Check worker state." }));
        process.exitCode = 1;
    }
}
const USAGE = [
    "remote prepare HOST_ALIAS JOB [--args JSON]",
    "remote run HOST_ALIAS JOB --request-id UUID --confirmation SHA256 [--args JSON]",
    "remote status HOST_ALIAS JOB --request-id UUID",
].join("\n");
export function remoteCli(argv) {
    if (argv.length === 0 || argv.includes("--help")) {
        console.log(USAGE);
        return;
    }
    const { values, positionals } = parseArgs({
        args: argv, allowPositionals: true, options: { args: STRING, "request-id": STRING, confirmation: STRING },
    });
    const [op, host, job] = positionals;
    if (positionals.length !== 3)
        throw new Error(USAGE);
    if (!host || !ALIAS.test(host))
        throw new Error("Provide a configured SSH host alias.");
    const request = {
        version: 1, op, job, ...(values.args !== undefined ? { args: parseJson(values.args) } : {}),
        ...(values["request-id"] !== undefined ? { requestId: values["request-id"] } : {}),
        ...(values.confirmation !== undefined ? { confirmation: values.confirmation } : {}),
    };
    validateRequest(request);
    const input = JSON.stringify(request) + "\n";
    if (Buffer.byteLength(input) > MAX_INPUT)
        throw new Error("Remote request exceeds 32 KiB.");
    const result = spawn.sync("ssh", [
        "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ClearAllForwardings=yes",
        "-o", "ConnectTimeout=10", "-s", host, "codex-dynamic-workflows",
    ], { input, encoding: "utf8", timeout: RUN_TIMEOUT_MS + 30_000, maxBuffer: MAX_RESULT * 2 });
    if (result.error)
        throw new Error(`SSH transport failed: ${result.error.message}`);
    let response;
    try {
        response = JSON.parse(result.stdout);
    }
    catch { /* Report the transport diagnostic below. */ }
    if (result.status !== 0 || !record(response)) {
        const error = record(response) && typeof response.error === "string" ? response.error : result.stderr.trim();
        throw new Error(error || "SSH worker returned no valid response. Check the configured subsystem.");
    }
    console.log(JSON.stringify(response, null, 2));
}
