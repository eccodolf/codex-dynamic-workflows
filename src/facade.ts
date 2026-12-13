/**
 * Ambient facade declarations the workflow script is typechecked against.
 * Mode "run" is the full authoring surface; mode "snippet" is the EvalWorkflowSnippet
 * bench: world reads and log only, no agents, holes, reports or artifacts.
 */
export type FacadeMode = "run" | "snippet";
export const CHANNEL_BUFFER_LIMIT = 1024;

const COMMON = `
declare function log(...values: unknown[]): void;
declare const world: {
  run(command: string, args: string[], opts?: {
    timeoutMs?: number;
    cwd?: string;
    output?: "capture" | "discard" | { tail: number };
  }): Promise<{ exitCode: number; stdout: string; stderr: string }>;
};
declare const files: {
  glob(pattern: string): Promise<string[]>;
  read(path: string, opts?: { maxBytes?: number }): Promise<string>;
  grep(pattern: string, glob: string, opts?: { maxResults?: number }): Promise<string[]>;
  grepMatches(pattern: string, glob: string, opts?: { maxResults?: number }): Promise<{ path: string; line: number; text: string }[]>;
};
declare const git: {
  changedFiles(base?: string): Promise<string[]>;
  status(): Promise<{ staged: string; working: string; path: string; originalPath?: string }[]>;
  diff(base?: string): Promise<string>;
  log(options?: { limit?: number }): Promise<{ commit: string; subject: string }[]>;
};
`;

const RUN_ONLY = `
declare function phase(name: string): void;
declare function report(item: unknown, tag?: string): void;
declare const __wfModelBrand: unique symbol;
/** A resolved model reference; obtain it from model(), never hand-write it. */
type ModelRef = { readonly [__wfModelBrand]: string };
/**
 * Route a typed key to a codex model id through ONE table, so model choices live in
 * one place and the router's type decides what exists:
 *   const ROUTES = { judge: "gpt-5.1-codex", scout: "gpt-5.1-mini" } as const;
 *   agent(name, { model: model(kind, ROUTES) })
 * Table values are string literals (the names the user uses with codex -m).
 */
declare function model<T extends string>(key: T, table: Record<T, string>): ModelRef;
declare function agent(name?: string, opts?: {
  /** Persona frozen at creation: the role and the standard of judgement. */
  system?: string;
  /** Model for this subagent only: a literal id or model(key, table). */
  model?: string | ModelRef;
  /** Narrow this agent to a read-only Codex sandbox. */
  readOnly?: boolean;
  /** Files or directories this writer may edit, relative to the project. Scheduling only. */
  writes?: string[];
}): Subagent;
interface Subagent {
  ask<T = string>(prompt: string): Promise<T>;
}
declare function hole<T = unknown>(name: string, prompt: string, body?: () => Promise<T> | T): Promise<T>;
declare function channel<T>(name: string): Channel<T>;
interface Channel<T> {
  /** Throws once ${CHANNEL_BUFFER_LIMIT} unconsumed values are buffered. */
  send(item: T): void;
  close(): void;
  [Symbol.asyncIterator](): AsyncIterator<T>;
}
declare function future<T>(body: () => Promise<T> | T): Promise<T>;
declare const artifact: {
  file(id: string, path: string, opts?: { title?: string; description?: string; primary?: boolean }): Promise<void>;
  markdown(id: string, content: string, opts?: { title?: string; description?: string; primary?: boolean }): Promise<void>;
  /** One row per point; rendered as a markdown table with ASCII bars. */
  chart(id: string, spec: { title?: string; points: { label: string; value: number }[] } | { title?: string; x: { field: string; label?: string }; y: { field: string; label?: string }; type?: "line" | "bar"; maxPoints?: number }, opts?: { title?: string; description?: string; primary?: boolean }): Promise<void>;
};
declare const run: { id: string; resumedFrom?: string };
declare const args: Record<string, unknown>;
`;

export function facadeSource(mode: FacadeMode): string {
  return mode === "run" ? COMMON + RUN_ONLY : COMMON;
}
