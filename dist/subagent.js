import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import spawn from "cross-spawn";
export function parseEscalation(text) {
    const trimmed = text.trim();
    // Only a reply that is exactly the escalation object counts — prose mentioning it does not.
    const stripped = trimmed.replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "").trim();
    if (!stripped.startsWith("{"))
        return undefined;
    try {
        const parsed = JSON.parse(stripped);
        if (parsed.escalate === true && typeof parsed.question === "string" && parsed.question.length > 0) {
            return {
                question: parsed.question,
                evidence: typeof parsed.evidence === "string" ? parsed.evidence : undefined,
            };
        }
    }
    catch {
        return undefined;
    }
    return undefined;
}
const CONTRACT = [
    "You are one subagent inside a workflow script. Contract:",
    "- Cite evidence as path:line for every claim you make about the workspace.",
    "- Never report a check you did not actually run; say plainly what you could not do.",
    "- If you are truly blocked on something only the workflow owner can answer (contradictory instructions, a fact only they know), reply with ONLY the JSON object {\"escalate\": true, \"question\": \"…\", \"evidence\": \"…\"} and nothing else. Do not use this for anything you can resolve yourself.",
].join("\n");
export function buildPrompt(req) {
    const parts = [];
    if (req.system)
        parts.push(`${req.system}\n`);
    parts.push(CONTRACT);
    parts.push(`TASK:\n${req.prompt}`);
    if (req.typeText) {
        parts.push(`Reply with ONLY valid JSON conforming to this TypeScript type — no prose, no markdown fences. The JSDoc comments describe what each field means:\n${req.typeText}`);
    }
    return parts.join("\n\n");
}
/** Codex event-stream lines are JSON; the session/thread id appears in the first events. */
export function extractSessionId(eventsText) {
    const re = /"(?:session_id|thread_id|conversation_id)"\s*:\s*"([^"]+)"/;
    for (const line of eventsText.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{"))
            continue;
        const m = re.exec(trimmed);
        if (m?.[1])
            return m[1];
    }
    return undefined;
}
/**
 * Token usage from the real event stream: turn.completed carries
 * usage.{input_tokens, cached_input_tokens, output_tokens}. There is no total_tokens
 * field; the journal records input+output, with cached tracked separately.
 */
export function extractUsage(eventsText) {
    let tokens = 0;
    let cached = 0;
    let found = false;
    for (const m of eventsText.matchAll(/"usage"\s*:\s*\{[^}]*\}/g)) {
        const usage = m[0];
        const input = /"input_tokens"\s*:\s*(\d+)/.exec(usage)?.[1];
        const output = /"output_tokens"\s*:\s*(\d+)/.exec(usage)?.[1];
        const cachedIn = /"cached_input_tokens"\s*:\s*(\d+)/.exec(usage)?.[1];
        if (input !== undefined || output !== undefined) {
            tokens = Math.max(tokens, Number(input ?? 0) + Number(output ?? 0));
            cached = Math.max(cached, Number(cachedIn ?? 0));
            found = true;
        }
    }
    return found ? { tokens, cached } : undefined;
}
export function codexBinary() {
    return process.env.CODEX_BIN || "codex";
}
export function codexAsk(req, childOut) {
    return new Promise((resolve, reject) => {
        const outFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wf-ask-")), "last.txt");
        // `exec resume` accepts neither -C nor --sandbox: the session keeps its own policy,
        // and the working directory is set through the process cwd for both paths.
        const baseArgs = req.resumeSessionId
            ? ["exec", "resume", req.resumeSessionId]
            : ["exec", "--sandbox", req.sandbox];
        baseArgs.push("--json", "--skip-git-repo-check", ...(req.model ? ["-m", req.model] : []), "-o", outFile, "-");
        const child = spawn(codexBinary(), baseArgs, { cwd: req.cwd, shell: false, windowsHide: true });
        childOut?.(child);
        let events = "";
        let stderrText = "";
        let settled = false;
        const fail = (err) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            reject(err);
        };
        const done = () => {
            if (settled)
                return;
            settled = true;
            let text = "";
            try {
                text = fs.readFileSync(outFile, "utf8");
            }
            catch {
                text = "";
            }
            cleanup();
            const exitOk = text.trim().length > 0;
            if (!exitOk) {
                reject(new Error(`codex exec produced no final message (stderr: ${stderrText.slice(0, 500) || "none"})`));
                return;
            }
            const usage = extractUsage(events);
            resolve({
                text,
                sessionId: extractSessionId(events),
                tokens: usage?.tokens,
                cachedTokens: usage?.cached,
            });
        };
        const cleanup = () => {
            try {
                fs.rmSync(path.dirname(outFile), { recursive: true, force: true });
            }
            catch {
                // best effort
            }
        };
        child.stdout?.on("data", (b) => {
            events += b.toString("utf8");
        });
        child.stderr?.on("data", (b) => {
            stderrText += b.toString("utf8");
        });
        child.on("error", (err) => fail(new Error(`codex exec failed to start: ${err.message}`)));
        child.on("close", () => done());
        try {
            child.stdin?.end(buildPrompt(req), "utf8");
        }
        catch (err) {
            fail(err);
        }
    });
}
