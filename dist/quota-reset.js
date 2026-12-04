import { StringDecoder } from "node:string_decoder";
import spawn from "cross-spawn";
import { killProcessTree, sha256 } from "./util.js";
const TIMEOUT_MS = 4_000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const INITIALIZE_ID = 1;
const LIMITS_ID = 2;
function record(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}
function codexQuota(result) {
    const buckets = record(result.rateLimitsByLimitId);
    const limits = record(buckets && Object.hasOwn(buckets, "codex") ? buckets.codex : result.rateLimits);
    if (!limits || (limits.limitId != null && limits.limitId !== "codex"))
        return;
    if (limits.spendControlReached === true ||
        (limits.rateLimitReachedType != null && limits.rateLimitReachedType !== "rate_limit_reached"))
        return;
    const { accountId, ordinaryUsageAllowed } = result;
    return {
        resetAt: latestReset(limits),
        accountHash: typeof accountId === "string" && accountId.trim() ? sha256(accountId) : undefined,
        usageAllowed: typeof ordinaryUsageAllowed === "boolean" ? ordinaryUsageAllowed : undefined,
    };
}
function latestReset(limits) {
    const now = Date.now();
    let latest;
    for (const value of [limits.primary, limits.secondary]) {
        const window = record(value);
        if (!window || typeof window.usedPercent !== "number" || !Number.isFinite(window.usedPercent) || window.usedPercent < 100)
            continue;
        if (typeof window.resetsAt !== "number" || !Number.isSafeInteger(window.resetsAt))
            return;
        const reset = window.resetsAt * 1000;
        if (reset <= now || reset > 8_640_000_000_000_000)
            return;
        if (latest === undefined || reset > latest)
            latest = reset;
    }
    return latest;
}
/** Read the account's Codex quota with the same launcher and working directory as the turn. */
export function readCodexQuota(runtime, cwd, onChild) {
    return new Promise((resolve) => {
        let child;
        try {
            child = spawn(runtime.command, [...runtime.argsPrefix, "app-server", "--listen", "stdio://"], { cwd, shell: false, windowsHide: true });
        }
        catch {
            resolve(undefined);
            return;
        }
        let settled = false;
        let outputBytes = 0;
        let pending = "";
        let waitingFor = INITIALIZE_ID;
        const decoder = new StringDecoder("utf8");
        const timer = setTimeout(() => finish(), TIMEOUT_MS);
        function finish(quota) {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            if (child.exitCode === null && child.signalCode === null && !child.killed)
                killProcessTree(child);
            child.stdin?.destroy();
            child.stdout?.destroy();
            child.stderr?.destroy();
            resolve(quota);
        }
        const send = (message) => { child.stdin?.write(JSON.stringify(message) + "\n"); };
        const withinOutputLimit = (chunk) => {
            outputBytes += chunk.length;
            if (outputBytes > MAX_OUTPUT_BYTES || child.killed)
                finish();
            return !settled;
        };
        child.once("error", () => finish());
        child.once("close", () => finish());
        child.stdin?.on("error", () => finish());
        child.stdout?.on("error", () => finish());
        child.stderr?.on("error", () => finish());
        child.stderr?.on("data", withinOutputLimit);
        child.stdout?.on("data", (chunk) => {
            if (!withinOutputLimit(chunk))
                return;
            pending += decoder.write(chunk);
            try {
                let newline;
                while (!settled && (newline = pending.indexOf("\n")) !== -1) {
                    const line = pending.slice(0, newline).trim();
                    pending = pending.slice(newline + 1);
                    if (!line)
                        continue;
                    const reply = record(JSON.parse(line));
                    if (!reply || reply.id !== waitingFor)
                        continue;
                    const result = record(reply.result);
                    if (!result || reply.error !== undefined) {
                        finish();
                        break;
                    }
                    if (waitingFor === INITIALIZE_ID) {
                        waitingFor = LIMITS_ID;
                        send({ method: "initialized" });
                        send({ id: LIMITS_ID, method: "account/rateLimits/read" });
                    }
                    else {
                        finish(codexQuota(result));
                    }
                }
            }
            catch {
                finish();
            }
        });
        try {
            onChild?.(child);
            if (child.killed) {
                finish();
                return;
            }
            send({ id: INITIALIZE_ID, method: "initialize", params: { clientInfo: { name: "codex-dynamic-workflows", version: "1.0.0" } } });
        }
        catch {
            finish();
        }
    });
}
