import * as fs from "node:fs";
import * as path from "node:path";
import type { WfRun } from "./engine.js";
import type { JournalEntry } from "./journal.js";
import { patchPath } from "./worktrees.js";

type ArtifactEntry = Extract<JournalEntry, { k: "artifact" }>;

// Only local run status exposes these paths. Reports and publication consume journal artifacts.
export function privatePatches(run: WfRun) {
  return run.meta.patches?.map(patch => ({ ...patch, path: patchPath(run.dir, patch) }));
}

export function publishedArtifacts(run: WfRun): ArtifactEntry[] {
  return run.journal.all().filter((entry) => entry.k === "artifact");
}

function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

export function localArtifact(run: WfRun, artifact: ArtifactEntry) {
  if (!artifact.path) return undefined;
  try {
    const isFile = artifact.kind === "file";
    const root = path.resolve(isFile ? run.meta.workspace : path.join(run.dir, "artifacts"));
    const candidate = path.resolve(isFile ? root : run.dir, artifact.path);
    if (!inside(root, candidate)) return undefined;
    const runRoot = fs.realpathSync(run.dir);
    const realRoot = fs.realpathSync(root);
    const file = fs.realpathSync(candidate);
    if (!inside(realRoot, file)) return undefined;
    if (isFile ? inside(path.dirname(runRoot), file) : !inside(runRoot, realRoot)) return undefined;
    const stats = fs.statSync(file);
    if (!stats.isFile()) return undefined;
    return { file, size: stats.size, name: path.basename(candidate) };
  } catch {
    return undefined;
  }
}

function portableArtifact(run: WfRun, artifact: ArtifactEntry) {
  const { k: _kind, path: file, ...metadata } = artifact;
  if (!file) return metadata;
  const root = path.resolve(artifact.kind === "file" ? run.meta.workspace : run.dir);
  const target = path.resolve(root, file);
  const publicationRoot = artifact.kind === "file" ? root : path.join(root, "artifacts");
  return {
    ...metadata,
    path: inside(publicationRoot, target) ? path.relative(root, target).split(path.sep).join("/") : undefined,
  };
}

function publicOutput(run: WfRun) {
  const first = run.agentOutput({ limit: 500 });
  const events = first.events;
  let page = first;
  while (page.hasMore) {
    page = run.agentOutput({ after: page.nextCursor, limit: 500 });
    events.push(...page.events);
  }
  return { events, truncated: first.truncated };
}

function portableError(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { stack: _stack, ...details } = value as Record<string, unknown>;
  return details;
}

export function exportRun(run: WfRun, includeOutput: boolean) {
  const snapshot = run.snapshot();
  return {
    run: {
      id: run.id, name: run.meta.name, status: run.meta.status, createdAt: run.meta.createdAt,
      startedAt: snapshot.startedAt, finishedAt: snapshot.finishedAt, durationMs: snapshot.durationMs,
      stopReason: run.meta.stopReason, supersedes: run.meta.supersedes, supersededBy: run.meta.supersededBy,
      rerunOf: run.meta.rerunOf,
    },
    statistics: { tokens: snapshot.tokens, cachedTokens: snapshot.cachedTokens, phases: snapshot.phases, agents: snapshot.agents },
    result: snapshot.result,
    error: portableError(snapshot.error),
    reports: run.journal.all().filter((entry) => entry.k === "report").map(({ item, tag }) => ({ item, tag })),
    artifacts: publishedArtifacts(run).map((artifact) => portableArtifact(run, artifact)),
    publicOutput: includeOutput ? publicOutput(run) : undefined,
  };
}

export function exportMarkdown(report: {
  run: { id: string };
  statistics?: unknown;
  result?: unknown;
  error?: unknown;
  reports?: unknown;
  artifacts?: unknown;
  publicOutput?: unknown;
}): string {
  const sections: [string, unknown][] = [
    ["Run", report.run], ["Statistics", report.statistics], ["Result", report.result], ["Error", report.error],
    ["Reports", report.reports], ["Artifacts", report.artifacts], ["Public output", report.publicOutput],
  ];
  const blocks = sections.flatMap(([label, value]) => value === undefined ? [] : [
    "## " + label,
    JSON.stringify(value, null, 2).split("\n").map((line) => "    " + line).join("\n"),
  ]);
  return ["# Workflow " + report.run.id, ...blocks].join("\n\n") + "\n";
}
