import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import spawn from "cross-spawn";
import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { CodexEventStream, type PublicCodexEvent } from "./codex-events.js";
import { killProcessTree } from "./util.js";
import { resolveCodexLaunch, prepareCodexRuntime, type CodexRuntime, type LaunchOptions } from "./launcher.js";
import { classifyModelFailure, ModelTurnError } from "./model-failure.js";
import { worktreeEnv } from "./worktrees.js";
export { resolveCodexLaunch, prepareCodexRuntime } from "./launcher.js";

export interface AskRequest {
  runtime?: CodexRuntime;
  /** Public available-event output, not necessarily token-level deltas. */
  onEvent?: (event: PublicCodexEvent) => void;
  cwd: string;
  isolatedWrites?: string[];
  integrationReview?: boolean;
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
  runtime: CodexRuntime;
  text: string;
  sessionId?: string;
  tokens?: number;
  cachedTokens?: number;
  /** Advisory item errors/config warnings; top-level turn failures reject the ask. */
  warnings: string[];
}

/** A generous default: a real subagent turn can run long; only a true stall should trip it. */
export const DEFAULT_ASK_TIMEOUT_MS = 30 * 60_000;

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
  if (!req.integrationReview) parts.push(CONTRACT);
  if (req.isolatedWrites) {
    parts.push("Work only in this detached checkout. Leave changes uncommitted. Do not switch branches or push. Allowed paths: " + JSON.stringify(req.isolatedWrites));
  }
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

/**
 * Token usage from the real event stream: turn.completed carries
 * usage.{input_tokens, cached_input_tokens, output_tokens}. There is no total_tokens
 * field; the journal records input+output, with cached tracked separately.
 */
export function extractUsage(eventsText: string): { tokens: number; cached: number } | undefined {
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

export function codexBinary(options: LaunchOptions = {}): string {
  return resolveCodexLaunch(options).command;
}

/** An ask that never produced a final message in time — the engine retries it once. */
export class AskTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AskTimeoutError";
  }
}

export function isAskTimeout(err: unknown): err is AskTimeoutError {
  return err instanceof Error && (err as Error).name === "AskTimeoutError";
}

/**
 * Codex emits config problems as completed error items in the event stream while the
 * turn otherwise succeeds; they are invisible unless someone reads the stream.
 */
export function collectWarnings(chunk: string, into: string[]): void {
  for (const line of chunk.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const event = JSON.parse(trimmed) as { type?: string; item?: { type?: string; message?: string } };
      if (event.type === "item.completed" && event.item?.type === "error" && event.item.message) {
        const message = event.item.message.slice(0, 300);
        if (!into.includes(message)) into.push(message);
      }
    } catch {
      // partial JSON across chunk boundaries: the next chunk completes it
    }
  }
}

export async function codexAsk(
  req: AskRequest,
  childOut?: (child: ChildProcess, runtime: CodexRuntime) => void,
  timeoutMs: number = DEFAULT_ASK_TIMEOUT_MS,
  maxDurationMs = Number(process.env.CODEX_WF_MAX_TURN_MS ?? 0),
): Promise<AskResult> {
  if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs < 0 || maxDurationMs > 2147483647) {
    throw new Error("CODEX_WF_MAX_TURN_MS must be between 0 and 2147483647.");
  }
  const runtime = req.runtime ?? await prepareCodexRuntime({ cwd: req.cwd });
  return new Promise((resolve, reject) => {
    const outFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wf-ask-")), "last.txt");
    // `exec resume` accepts neither -C nor --sandbox: the session keeps its own policy,
    // and the working directory is set through the process cwd for both paths.
    const baseArgs = req.resumeSessionId
      ? ["exec", "resume", req.resumeSessionId]
      : ["exec", "--sandbox", req.sandbox];
    baseArgs.push(
      "--json",
      "--skip-git-repo-check",
      ...(req.model ? ["-m", req.model] : []),
      "-o",
      outFile,
      "-",
    );
    const removeOutput = (): void => {
      try {
        fs.rmSync(path.dirname(outFile), { recursive: true, force: true });
      } catch {
        // best effort
      }
    };
    let child: ChildProcess;
    try {
      child = spawn(runtime.command, [...runtime.argsPrefix, ...baseArgs], {
        cwd: req.cwd, shell: false, windowsHide: true, env: req.isolatedWrites || req.integrationReview ? worktreeEnv() : undefined,
      });
    } catch (err) {
      removeOutput();
      reject(new Error(`codex exec failed to start: ${(err as Error).message}`));
      return;
    }

    let settled = false;
    let stderrText = "";
    let stderrEnded = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const stderrDecoder = new StringDecoder("utf8");
    const notify = (event: PublicCodexEvent): void => {
      if (settled) return;
      if (event.kind !== "stderr" && event.kind !== "warning" && event.kind !== "error") timer?.refresh();
      try {
        const result: unknown = req.onEvent?.(event);
        if (result && typeof (result as PromiseLike<unknown>).then === "function") {
          void Promise.resolve(result).catch(() => {});
        }
      } catch {
        // Activity observers cannot interrupt model work.
      }
    };
    const parser = new CodexEventStream(notify);
    const onStdout = (chunk: Buffer | string): void => {
      if (!settled) parser.write(chunk);
    };
    const onStdoutEnd = (): void => {
      if (!settled) parser.end();
    };
    const stderr = (text: string): void => {
      if (!text) return;
      // Only a bounded diagnostic tail is retained; stdout lives solely in the parser.
      stderrText = (stderrText + text).slice(-16 * 1024);
      const bytes = Buffer.from(text, "utf8");
      let start = 0;
      while (start < bytes.length && !settled) {
        let end = Math.min(start + 16 * 1024, bytes.length);
        while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
        notify({ kind: "stderr", text: bytes.toString("utf8", start, end) });
        start = end;
      }
    };
    const onStderr = (chunk: Buffer | string): void => {
      if (!settled) stderr(stderrDecoder.write(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk));
    };
    const endStderr = (): void => {
      if (stderrEnded) return;
      stderrEnded = true;
      stderr(stderrDecoder.end());
    };
    const onStderrEnd = (): void => {
      if (!settled) endStderr();
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      clearTimeout(deadline);
      child.stdout?.off("data", onStdout);
      child.stdout?.off("end", onStdoutEnd);
      child.stderr?.off("data", onStderr);
      child.stderr?.off("end", onStderrEnd);
      removeOutput();
    };
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      killProcessTree(child);
      cleanup();
      reject(err);
    };
    const done = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      // Stream `end` normally flushed these before `close`. Finalize metadata as a
      // fallback, but never deliver activity after close or after timeout ownership ended.
      settled = true;
      parser.end();
      endStderr();
      const diagnostic = stderrText.slice(-500) || "none";
      const failure = !signal && parser.failure ? classifyModelFailure(parser.failure) : undefined;
      let problem = signal
        ? `codex exec terminated by signal ${signal} (stderr: ${diagnostic})`
        : code !== 0
          ? `codex exec exited with code ${code ?? "unknown"} (stderr: ${diagnostic})`
          : parser.failure ? `codex exec failed: ${parser.failure}` : undefined;
      let text = "";
      if (!problem) {
        try { text = fs.readFileSync(outFile, "utf8"); } catch { /* No final message. */ }
        if (!text.trim()) problem = `codex exec produced no final message (stderr: ${diagnostic})`;
      }
      cleanup();
      if (problem) {
        reject(failure ? new ModelTurnError(failure) : new Error(problem));
        return;
      }
      resolve({
        runtime,
        text,
        sessionId: parser.sessionId,
        tokens: parser.tokens,
        cachedTokens: parser.cachedTokens,
        warnings: parser.warnings,
      });
    };

    child.stdout?.on("data", onStdout);
    child.stdout?.on("end", onStdoutEnd);
    child.stderr?.on("data", onStderr);
    child.stderr?.on("end", onStderrEnd);
    child.on("error", (err) => fail(new Error(`codex exec failed to start: ${err.message}`)));
    child.once("close", done);
    child.stdin?.on("error", (err) => fail(new Error(`codex exec input failed: ${err.message}`)));
    timer = setTimeout(() => {
      fail(new AskTimeoutError(`codex exec for "${req.prompt.slice(0, 80)}" was idle for ${timeoutMs}ms`));
    }, timeoutMs);
    if (maxDurationMs) deadline = setTimeout(() => {
      fail(new Error(`codex exec exceeded maximum duration of ${maxDurationMs}ms`));
    }, maxDurationMs);

    try {
      childOut?.(child, runtime);
      if (!settled) child.stdin?.end(buildPrompt(req), "utf8");
    } catch (err) {
      fail(err as Error);
    }
  });
}
