import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import spawn from "cross-spawn";
import type { ChildProcess } from "node:child_process";

export interface AskRequest {
  cwd: string;
  prompt: string;
  /** Persona frozen at agent creation. */
  system?: string;
  model?: string;
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  /** Rendered TypeScript type the reply must conform to, if the ask is typed. */
  typeText?: string;
  /** Session id of this subagent's previous ask, if any. */
  resumeSessionId?: string;
}

export interface AskResult {
  text: string;
  sessionId?: string;
  tokens?: number;
}

export interface Escalation {
  question: string;
  evidence?: string;
}

export function parseEscalation(text: string): Escalation | undefined {
  const trimmed = text.trim();
  // Only a reply that is exactly the escalation object counts — prose mentioning it does not.
  const stripped = trimmed.replace(/^```(?:json)?\s*/,"").replace(/\s*```$/,"").trim();
  if (!stripped.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(stripped) as Record<string, unknown>;
    if (parsed.escalate === true && typeof parsed.question === "string" && parsed.question.length > 0) {
      return {
        question: parsed.question,
        evidence: typeof parsed.evidence === "string" ? parsed.evidence : undefined,
      };
    }
  } catch {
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

export function buildPrompt(req: AskRequest): string {
  const parts: string[] = [];
  if (req.system) parts.push(`${req.system}\n`);
  parts.push(CONTRACT);
  parts.push(`TASK:\n${req.prompt}`);
  if (req.typeText) {
    parts.push(
      `Reply with ONLY valid JSON conforming to this TypeScript type — no prose, no markdown fences. The JSDoc comments describe what each field means:\n${req.typeText}`,
    );
  }
  return parts.join("\n\n");
}

/** Codex event-stream lines are JSON; the session/thread id appears in the first events. */
export function extractSessionId(eventsText: string): string | undefined {
  const re = /"(?:session_id|thread_id|conversation_id)"\s*:\s*"([^"]+)"/;
  for (const line of eventsText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    const m = re.exec(trimmed);
    if (m?.[1]) return m[1];
  }
  return undefined;
}

export function extractTokens(eventsText: string): number | undefined {
  let total = 0;
  let found = false;
  for (const m of eventsText.matchAll(/"total_tokens"\s*:\s*(\d+)/g)) {
    total = Math.max(total, Number(m[1]));
    found = true;
  }
  return found ? total : undefined;
}

export function codexBinary(): string {
  return process.env.CODEX_BIN || "codex";
}

export function codexAsk(req: AskRequest, childOut?: (child: ChildProcess) => void): Promise<AskResult> {
  return new Promise((resolve, reject) => {
    const outFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wf-ask-")), "last.txt");
    const baseArgs = ["exec"];
    if (req.resumeSessionId) baseArgs.push("resume", req.resumeSessionId);
    baseArgs.push(
      "--json",
      "--skip-git-repo-check",
      "-C",
      req.cwd,
      "--sandbox",
      req.sandbox,
      ...(req.model ? ["-m", req.model] : []),
      "-o",
      outFile,
      "-",
    );
    const child = spawn(codexBinary(), baseArgs, { shell: false, windowsHide: true });
    childOut?.(child);

    let events = "";
    let stderrText = "";
    let settled = false;

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const done = (): void => {
      if (settled) return;
      settled = true;
      let text = "";
      try {
        text = fs.readFileSync(outFile, "utf8");
      } catch {
        text = "";
      }
      cleanup();
      const exitOk = text.trim().length > 0;
      if (!exitOk) {
        reject(new Error(`codex exec produced no final message (stderr: ${stderrText.slice(0, 500) || "none"})`));
        return;
      }
      resolve({ text, sessionId: extractSessionId(events), tokens: extractTokens(events) });
    };
    const cleanup = (): void => {
      try {
        fs.rmSync(path.dirname(outFile), { recursive: true, force: true });
      } catch {
        // best effort
      }
    };

    child.stdout?.on("data", (b: Buffer) => {
      events += b.toString("utf8");
    });
    child.stderr?.on("data", (b: Buffer) => {
      stderrText += b.toString("utf8");
    });
    child.on("error", (err) => fail(new Error(`codex exec failed to start: ${err.message}`)));
    child.on("close", () => done());

    try {
      child.stdin?.end(buildPrompt(req), "utf8");
    } catch (err) {
      fail(err as Error);
    }
  });
}
