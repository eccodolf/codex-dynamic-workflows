/**
 * Ambient facade declarations the workflow script is typechecked against.
 * Mode "run" is the full authoring surface; mode "snippet" is the EvalWorkflowSnippet
 * bench: world reads and log only, no agents, holes, reports or artifacts.
 */
export type FacadeMode = "run" | "snippet";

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
};
declare const git: {
  changedFiles(base?: string): Promise<string[]>;
};
`;

const RUN_ONLY = `
declare function phase(name: string): void;
declare function report(item: unknown, tag?: string): void;
declare function agent(name?: string, opts?: {
  /** Persona frozen at creation: the role and the standard of judgement. */
  system?: string;
  /** Model id for this subagent only; the name the user used. */
  model?: string;
  budget?: { webSearch?: number };
}): Subagent;
interface Subagent {
  ask<T = string>(prompt: string): Promise<T>;
}
declare function hole<T = unknown>(name: string, prompt: string, body?: () => Promise<T> | T): Promise<T>;
declare function channel<T>(name: string): Channel<T>;
interface Channel<T> {
  send(item: T): void;
  close(): void;
  [Symbol.asyncIterator](): AsyncIterator<T>;
}
declare function future<T>(body: () => Promise<T> | T): Promise<T>;
declare const artifact: {
  file(id: string, path: string, opts?: { title?: string; description?: string; primary?: boolean }): Promise<void>;
  markdown(id: string, content: string, opts?: { title?: string; description?: string; primary?: boolean }): Promise<void>;
  /** One row per point; rendered as a markdown table with ASCII bars. */
  chart(id: string, spec: { title?: string; points: { label: string; value: number }[] }, opts?: { title?: string; description?: string; primary?: boolean }): Promise<void>;
};
declare const run: { id: string; resumedFrom?: string };
declare const args: Record<string, unknown>;
`;

export function facadeSource(mode: FacadeMode): string {
  return mode === "run" ? COMMON + RUN_ONLY : COMMON;
}
