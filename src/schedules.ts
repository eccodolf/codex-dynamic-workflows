import * as fs from "node:fs";
import * as path from "node:path";
import { compileWorkflow, formatDiagnostics } from "./compiler.js";
import { acquireWorkflowOwner, executionState, WorkflowOwnershipError, type Engine, type WfRun } from "./engine.js";
import { readConfigDefaultModel } from "./models.js";
import { sha256, writeFileAtomic } from "./util.js";

const SCHEDULE_ID = /^schedule-[a-f0-9]{32}$/;
const PERMISSIONS = { sandbox: "read-only", worldCommands: "deny" } as const;

interface SchedulePlan {
  workspace: string;
  savedWorkflow: NonNullable<WfRun["meta"]["savedWorkflow"]>;
  script: string;
  scriptDigest: string;
  args: Record<string, unknown>;
  startAt: string;
  everyMinutes: number;
  permissions: typeof PERMISSIONS;
  model: string | null;
  maxConcurrency: 1;
  maxTokens: number;
}

interface Schedule {
  version: 1;
  id: string;
  enabled: boolean;
  nextAt: string;
  plan: SchedulePlan;
  lastOccurrence?: { dueAt: string; runId: string };
}

interface ScheduleOccurrence {
  scheduleId: string;
  state: "started" | "existing" | "busy" | "error";
  dueAt?: string;
  runId?: string;
  status?: WfRun["meta"]["status"];
  error?: string;
}

function occurrenceId(schedule: Schedule): string {
  return `wf-scheduled-${sha256(JSON.stringify([schedule.id, schedule.nextAt])).slice(0, 32)}`;
}

function startUnattended(run: WfRun): Promise<void> {
  const stopForQuestion = () => {
    if (!run.questionsPending.size) return;
    run.events.off("change", stopForQuestion);
    run.stop("Scheduled workflow requires user input. Resume it interactively.");
  };
  run.events.on("change", stopForQuestion);
  return run.startExecution().finally(() => run.events.off("change", stopForQuestion));
}

function scheduleId(plan: SchedulePlan): string {
  return `schedule-${sha256(JSON.stringify(plan)).slice(0, 32)}`;
}

function utcTime(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) {
    throw new Error("start_at must be a UTC timestamp such as 2026-12-04T12:00:00Z");
  }
  const time = Date.parse(value);
  const normalized = value.includes(".") ? value : value.replace(/Z$/, ".000Z");
  if (!Number.isFinite(time) || new Date(time).toISOString() !== normalized) {
    throw new Error("start_at must be a valid UTC timestamp");
  }
  return normalized;
}

function integer(value: unknown, label: string, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${label} must be an integer from 1 to ${maximum}`);
  }
  return value;
}

export function prepareSchedule(input: {
  workspace: string;
  savedWorkflow: SchedulePlan["savedWorkflow"];
  script: string;
  scriptPath: string;
  args: Record<string, unknown>;
  startAt: unknown;
  everyMinutes: unknown;
  model: unknown;
  maxTokens: unknown;
}): Schedule {
  if (input.model !== undefined && (typeof input.model !== "string" || !input.model.trim())) {
    throw new Error("model must be a non-empty string");
  }
  const startAt = utcTime(input.startAt);
  const everyMinutes = integer(input.everyMinutes, "every_minutes", 525_600);
  const maxTokens = integer(input.maxTokens ?? 10_000, "max_tokens", 1_000_000);
  const compiled = compileWorkflow(input.scriptPath, input.script, "run");
  if (!compiled.ok) throw new Error(formatDiagnostics(compiled.diagnostics));
  if (compiled.commands.length) throw new Error("Scheduled workflows cannot run external world commands.");
  const plan: SchedulePlan = {
    workspace: input.workspace,
    savedWorkflow: input.savedWorkflow,
    script: input.script,
    scriptDigest: sha256(input.script),
    args: input.args,
    startAt,
    everyMinutes,
    permissions: PERMISSIONS,
    model: typeof input.model === "string" ? input.model.trim() : readConfigDefaultModel() ?? null,
    maxConcurrency: 1,
    maxTokens,
  };
  return { version: 1, id: scheduleId(plan), enabled: true, nextAt: startAt, plan };
}

export function schedulePreview(schedule: Schedule) {
  return { ...scheduleSummary(schedule), args: schedule.plan.args, script: schedule.plan.script };
}

function scheduleSummary(schedule: Schedule) {
  const { script: _script, args: _args, ...description } = schedule.plan;
  return { id: schedule.id, enabled: schedule.enabled, nextAt: schedule.nextAt, lastOccurrence: schedule.lastOccurrence, ...description };
}

export class ScheduleStore {
  private readonly root: string;

  constructor(private readonly engine: Engine) {
    this.root = path.join(path.dirname(engine.runsDir()), "schedules");
  }

  private directory(id: string): string {
    if (!SCHEDULE_ID.test(id)) throw new Error("Invalid schedule id.");
    return path.join(this.root, id);
  }

  private ids(): string[] {
    if (!fs.existsSync(this.root)) return [];
    return fs.readdirSync(this.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && SCHEDULE_ID.test(entry.name))
      .map((entry) => entry.name).sort();
  }

  private read(id: string): Schedule | undefined {
    const file = path.join(this.directory(id), "schedule.json");
    if (!fs.existsSync(file)) return undefined;
    const schedule = JSON.parse(fs.readFileSync(file, "utf8")) as Schedule;
    if (schedule?.version !== 1 || schedule.id !== id || !schedule.plan || scheduleId(schedule.plan) !== id ||
        schedule.plan.scriptDigest !== sha256(schedule.plan.script) || typeof schedule.enabled !== "boolean" ||
        typeof schedule.nextAt !== "string" || !Number.isFinite(Date.parse(schedule.nextAt))) {
      throw new Error(`Invalid or modified schedule ${id}.`);
    }
    return schedule;
  }

  private write(schedule: Schedule): void {
    writeFileAtomic(path.join(this.directory(schedule.id), "schedule.json"), JSON.stringify(schedule));
  }

  save(schedule: Schedule) {
    const dir = this.directory(schedule.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const release = acquireWorkflowOwner(dir, `schedule ${schedule.id}`);
    try {
      const current = this.read(schedule.id);
      if (current) return scheduleSummary(current);
      this.write(schedule);
      return scheduleSummary(schedule);
    } finally {
      release();
    }
  }

  list() {
    return this.ids().flatMap((id) => {
      const schedule = this.read(id);
      return schedule ? [scheduleSummary(schedule)] : [];
    });
  }

  disable(id: string) {
    const dir = this.directory(id);
    if (!fs.existsSync(dir)) throw new Error(`No schedule "${id}".`);
    const release = acquireWorkflowOwner(dir, `schedule ${id}`);
    try {
      const schedule = this.read(id);
      if (!schedule) throw new Error(`No schedule "${id}".`);
      if (schedule.enabled) {
        schedule.enabled = false;
        this.write(schedule);
      }
      return scheduleSummary(schedule);
    } finally {
      release();
    }
  }

  async tick(now = Date.now()): Promise<ScheduleOccurrence[]> {
    const attempts = await Promise.all(this.ids().map(async (id): Promise<ScheduleOccurrence | undefined> => {
      try {
        return await this.tickOne(id, now);
      } catch (error) {
        if (error instanceof WorkflowOwnershipError) return { scheduleId: id, state: "busy" };
        return { scheduleId: id, state: "error", error: (error as Error).message };
      }
    }));
    return attempts.filter((attempt) => attempt !== undefined);
  }

  private async tickOne(id: string, now: number): Promise<ScheduleOccurrence | undefined> {
    const candidate = this.read(id);
    if (!candidate?.enabled || Date.parse(candidate.nextAt) > now) return;
    const release = acquireWorkflowOwner(this.directory(id), `schedule ${id}`);
    let execution: Promise<void> | undefined;
    let run: WfRun;
    let dueAt: string;
    try {
      const schedule = this.read(id);
      if (!schedule?.enabled || Date.parse(schedule.nextAt) > now) return;
      dueAt = schedule.nextAt;
      const runId = occurrenceId(schedule);
      const previousId = schedule.lastOccurrence?.runId;
      if (previousId && previousId !== runId) {
        let previous = this.findRun(previousId);
        const seen = new Set<string>();
        while (previous?.meta.supersededBy) {
          if (seen.has(previous.id)) throw new Error("Circular amendment history for scheduled run " + previousId);
          seen.add(previous.id);
          previous = this.engine.getRun(previous.meta.supersededBy);
        }
        if (previous?.meta.pauseState) return { scheduleId: id, state: "busy", runId: previous.id };
        if (previous && previous.meta.status === "running") {
          const state = executionState(previous.dir, previous.meta.status, previous.isLive(), previous.readOnly);
          if (state !== "interrupted") return { scheduleId: id, state: "busy", runId: previous.id };
        }
      }
      const plan = schedule.plan;
      if (fs.realpathSync(plan.workspace) !== plan.workspace || !fs.statSync(plan.workspace).isDirectory()) {
        throw new Error("The scheduled workspace is no longer the approved working directory.");
      }
      run = this.findRun(runId) ?? this.engine.createRun({
        id: runId, name: plan.savedWorkflow.name, script: plan.script, workspace: plan.workspace,
        savedWorkflow: plan.savedWorkflow, args: plan.args, model: plan.model ?? undefined,
        maxConcurrency: plan.maxConcurrency, maxTokens: plan.maxTokens, ...plan.permissions,
      });
      if (run.meta.status === "awaiting_confirmation") {
        execution = run.withOwnership(() => {
          this.checkDraft(run, plan);
          return startUnattended(run);
        });
      }
      // A retry derives the same run id until this write advances the due time.
      const due = Date.parse(dueAt);
      const interval = schedule.plan.everyMinutes * 60_000;
      schedule.nextAt = new Date(due + (Math.floor((now - due) / interval) + 1) * interval).toISOString();
      schedule.lastOccurrence = { dueAt, runId };
      this.write(schedule);
    } finally {
      release();
    }
    await execution;
    return { scheduleId: id, state: execution ? "started" : "existing", dueAt, runId: run.id, status: run.meta.status };
  }

  private findRun(id: string): WfRun | undefined {
    if (!/^wf-scheduled-[a-f0-9]{32}$/.test(id)) throw new Error("Invalid scheduled run id.");
    if (!fs.existsSync(path.join(this.engine.runsDir(), id, "meta.json"))) return undefined;
    return this.engine.getRun(id);
  }

  private checkDraft(run: WfRun, plan: SchedulePlan): void {
    const meta = run.meta;
    if (run.readOnly || meta.workspace !== plan.workspace || meta.scriptDigest !== plan.scriptDigest ||
        sha256(fs.readFileSync(meta.scriptPath, "utf8")) !== plan.scriptDigest ||
        JSON.stringify(meta.savedWorkflow) !== JSON.stringify(plan.savedWorkflow) ||
        JSON.stringify(meta.args) !== JSON.stringify(plan.args) || (meta.model ?? null) !== plan.model ||
        meta.sandbox !== plan.permissions.sandbox || meta.worldCommands !== plan.permissions.worldCommands ||
        meta.maxTokens !== plan.maxTokens || meta.maxConcurrency !== plan.maxConcurrency) {
      throw new Error(`Reserved draft ${run.id} differs from the approved schedule.`);
    }
  }
}
