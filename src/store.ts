import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { hasNonlinearFlow, LINEAR_WORKFLOW } from "./compiler.js";

export type SavedWorkflowScope = "project" | "global";

export interface SavedArgDecl {
  type: "string" | "number" | "boolean" | "json";
  description: string;
  required?: boolean;
  default?: unknown;
}

interface SavedDefinition {
  name: string;
  description: string;
  whenToUse?: string;
  sourceRunId?: string;
  args?: Record<string, SavedArgDecl>;
  script: string;
}

export interface SavedWorkflow extends SavedDefinition {
  id: string;
  revision: number;
  scope: SavedWorkflowScope;
  file: string;
}

export interface SavedWorkflowBundle {
  format: "codex-dynamic-workflow";
  version: 1;
  workflow: SavedDefinition;
}

interface SaveOptions {
  scope: SavedWorkflowScope;
  overwrite?: boolean;
  expectedRevision?: number;
  expectedId?: string;
}

interface SelectedWorkflow {
  name: string;
  scope: SavedWorkflowScope;
  expectedRevision: number;
  expectedId?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkName(name: string): void {
  if (!/^[\w.-]{1,64}$/.test(name)) {
    throw new Error("saved workflow name must be 1-64 chars of letters, digits, dot, dash, underscore");
  }
}

function checkArgValue(value: unknown, type: SavedArgDecl["type"], label: string): void {
  if (type === "json") {
    try {
      JSON.stringify(value, (_, item: unknown) => {
        if (typeof item === "function" || typeof item === "undefined" || typeof item === "symbol" ||
            typeof item === "number" && !Number.isFinite(item)) throw new Error("non-JSON value");
        return item;
      });
      return;
    } catch { throw new Error(label + " must be valid JSON"); }
  }
  if (typeof value !== type || type === "number" && !Number.isFinite(value)) {
    throw new Error(label + " must be a " + type);
  }
}

function definition(input: unknown): SavedDefinition {
  if (!record(input) || typeof input.name !== "string" || typeof input.description !== "string" ||
      typeof input.script !== "string" || input.whenToUse !== undefined && typeof input.whenToUse !== "string") {
    throw new Error("saved workflow must have a name, description and script");
  }
  checkName(input.name);
  const sourceRunId = input.sourceRunId;
  if (sourceRunId !== undefined && (typeof sourceRunId !== "string" || !/^wf-[a-z0-9]+-[a-z0-9]+$/.test(sourceRunId))) {
    throw new Error("invalid saved workflow source run id");
  }
  let args: SavedDefinition["args"];
  if (input.args !== undefined) {
    if (!record(input.args)) throw new Error("saved workflow arguments must be an object");
    const declarations: [string, SavedArgDecl][] = [];
    for (const [key, decl] of Object.entries(input.args)) {
      if (!key || !record(decl) || typeof decl.description !== "string" || !decl.description.trim()) {
        throw new Error("saved workflow argument " + JSON.stringify(key) + " needs a description");
      }
      const { type, required, default: defaultValue } = decl;
      if (type !== "string" && type !== "number" && type !== "boolean" && type !== "json") {
        throw new Error("invalid saved workflow argument type for " + JSON.stringify(key));
      }
      if (required !== undefined && typeof required !== "boolean") {
        throw new Error("invalid required flag for argument " + JSON.stringify(key));
      }
      if (defaultValue !== undefined) checkArgValue(defaultValue, type, "default for argument " + JSON.stringify(key));
      declarations.push([key, { type, description: decl.description, ...(required === undefined ? {} : { required }),
        ...(defaultValue === undefined ? {} : { default: defaultValue }) }]);
    }
    args = Object.fromEntries(declarations);
  }
  return { name: input.name, description: input.description, script: input.script, whenToUse: input.whenToUse, sourceRunId, args };
}

function checkSelection(saved: SavedWorkflow | undefined, expected: { expectedId?: string; expectedRevision?: number }): void {
  if (expected.expectedId !== undefined && expected.expectedId !== saved?.id) {
    throw new Error("saved workflow identity changed since selection");
  }
  if (expected.expectedRevision !== undefined && expected.expectedRevision !== saved?.revision) {
    throw new Error("saved workflow revision changed since selection");
  }
}

function writeDefinition(saved: SavedWorkflow): void {
  const temp = saved.file + "." + randomUUID() + ".tmp";
  const data = { version: 1, id: saved.id, revision: saved.revision, ...definition(saved) };
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(data, null, 2) + "\n", "utf8"); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temp, saved.file);
  } finally { fs.rmSync(temp, { force: true }); }
}

function withDefinitionLocks<T>(files: string[], action: () => T): T {
  const locks: string[] = [];
  try {
    for (const file of [...new Set(files)].sort()) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const lock = file + ".lock";
      let fd: number;
      try { fd = fs.openSync(lock, "wx", 0o600); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("saved workflow is being updated: " + file);
        throw error;
      }
      locks.push(lock);
      fs.closeSync(fd);
    }
    return action();
  } finally {
    for (const lock of locks.reverse()) fs.rmSync(lock, { force: true });
  }
}

export class Store {
  constructor(public readonly workspace: string) {}

  projectSavedDir(): string {
    return path.join(this.workspace, ".codex-workflow", "saved");
  }

  globalSavedDir(): string {
    const home = process.env.CODEX_WF_HOME || path.join(os.homedir(), ".codex-workflow");
    return path.join(home, "saved");
  }

  draftsDir(): string {
    return path.join(this.workspace, ".codex-workflow", "drafts");
  }

  private savedDir(scope: SavedWorkflowScope): string {
    if (scope === "project") return this.projectSavedDir();
    if (scope === "global") return this.globalSavedDir();
    throw new Error("saved workflow scope must be project or global");
  }

  private savedFile(name: string, scope: SavedWorkflowScope): string {
    checkName(name);
    return path.join(this.savedDir(scope), name + ".json");
  }

  private readSaved(file: string, scope: SavedWorkflowScope): SavedWorkflow | undefined {
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!info) return undefined;
    if (!info.isFile()) throw new Error("saved workflow must be a regular file: " + file);
    const contents = fs.readFileSync(file, "utf8");
    const data = JSON.parse(contents);
    const workflow = definition(data);
    if (path.basename(file, ".json") !== workflow.name) throw new Error("saved workflow name does not match the filename");
    if (data.version === undefined) {
      // Old definitions get an identity without rewriting a user's file on read.
      const id = "legacy-" + createHash("sha256").update(fs.realpathSync(file)).update("\0").update(contents).digest("hex");
      return { ...workflow, id, revision: 1, scope, file };
    }
    if (data.version !== 1 || typeof data.id !== "string" || !data.id ||
        !Number.isSafeInteger(data.revision) || data.revision < 1) {
      throw new Error("unsupported saved workflow version or invalid identity/revision");
    }
    return { ...workflow, id: data.id, revision: data.revision, scope, file };
  }

  previewDefinition(input: SavedDefinition): SavedDefinition {
    return definition(input);
  }

  save(input: SavedDefinition & SaveOptions): SavedWorkflow {
    const workflow = definition(input);
    if (!hasNonlinearFlow(workflow.script)) throw new Error(LINEAR_WORKFLOW);
    const file = this.savedFile(workflow.name, input.scope);
    return withDefinitionLocks([file], () => {
      const current = this.readSaved(file, input.scope);
      checkSelection(current, input);
      if (current && !input.overwrite && input.expectedRevision === undefined) {
        throw new Error("a saved workflow named " + JSON.stringify(workflow.name) +
          " already exists (" + input.scope + "). Select its revision to replace it.");
      }
      const saved = { ...workflow, id: current?.id ?? randomUUID(),
        revision: (current?.revision ?? 0) + 1, scope: input.scope, file };
      writeDefinition(saved);
      return saved;
    });
  }

  list(scope?: SavedWorkflowScope | "all"): { workflows: SavedWorkflow[]; invalid: string[] } {
    const out = new Map<string, SavedWorkflow>();
    const invalid: string[] = [];
    const scopes: SavedWorkflowScope[] = !scope || scope === "all" ? ["global", "project"] : [scope];
    for (const currentScope of scopes) {
      const dir = this.savedDir(currentScope);
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir)) {
        if (!entry.endsWith(".json")) continue;
        const file = path.join(dir, entry);
        try {
          const saved = this.readSaved(file, currentScope);
          if (saved) out.set(scope === "all" ? currentScope + "/" + saved.name : saved.name, saved);
        } catch (error) {
          invalid.push(file + ": " + (error as Error).message);
        }
      }
    }
    return { workflows: [...out.values()].sort((a, b) => a.name.localeCompare(b.name)), invalid };
  }

  get(name: string, scope?: SavedWorkflowScope, expected?: Pick<SaveOptions, "expectedId" | "expectedRevision">): SavedWorkflow {
    const scopes: SavedWorkflowScope[] = scope ? [scope] : ["project", "global"];
    for (const currentScope of scopes) {
      const result = this.readSaved(this.savedFile(name, currentScope), currentScope);
      if (result) {
        if (expected) checkSelection(result, expected);
        return result;
      }
    }
    throw new Error("no saved workflow named " + JSON.stringify(name) + (scope ? " in scope " + scope : ""));
  }

  private getSelected(input: SelectedWorkflow): SavedWorkflow {
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw new Error("select a valid saved workflow revision first");
    }
    const selected = this.get(input.name, input.scope);
    checkSelection(selected, input);
    return selected;
  }

  move(input: SelectedWorkflow & { toScope: SavedWorkflowScope; targetName?: string }): SavedWorkflow {
    const from = this.savedFile(input.name, input.scope);
    const name = input.targetName ?? input.name;
    const file = this.savedFile(name, input.toScope);
    return withDefinitionLocks([from, file], () => {
      const old = this.getSelected(input);
      if (from === file) return old;
      if (fs.lstatSync(file, { throwIfNoEntry: false })) {
        throw new Error("a saved workflow named " + JSON.stringify(name) + " already exists (" + input.toScope + ")");
      }
      const moved = { ...old, name, revision: old.revision + 1, file, scope: input.toScope };
      writeDefinition(moved);
      try { fs.unlinkSync(from); }
      catch (error) { fs.unlinkSync(file); throw error; }
      return moved;
    });
  }

  remove(input: SelectedWorkflow): SavedWorkflow {
    const file = this.savedFile(input.name, input.scope);
    return withDefinitionLocks([file], () => {
      const selected = this.getSelected(input);
      fs.unlinkSync(file);
      return selected;
    });
  }

  exportDefinition(name: string, scope?: SavedWorkflowScope): SavedWorkflowBundle {
    return { format: "codex-dynamic-workflow", version: 1, workflow: definition(this.get(name, scope)) };
  }

  importDefinition(bundle: unknown, options: SaveOptions & { name?: string }): SavedWorkflow {
    if (!record(bundle) || bundle.format !== "codex-dynamic-workflow" || bundle.version !== 1) {
      throw new Error("unsupported saved workflow bundle format or version");
    }
    const workflow = definition(bundle.workflow);
    return this.save({ ...workflow, ...options, name: options.name ?? workflow.name });
  }

  /** Validate the arguments and resolve defaults for the actual run. */
  validateArgs(saved: SavedWorkflow, args: Record<string, unknown>): Record<string, unknown> {
    const decls = saved.args ?? {};
    const values: [string, unknown][] = [];
    for (const [key, decl] of Object.entries(decls)) {
      const value = Object.hasOwn(args, key) ? args[key] : decl.default;
      if (value === undefined) {
        if (decl.required) throw new Error("missing required argument " + JSON.stringify(key) + ": " + decl.description);
        continue;
      }
      checkArgValue(value, decl.type, "argument " + JSON.stringify(key));
      values.push([key, value]);
    }
    for (const key of Object.keys(args)) {
      if (!Object.hasOwn(decls, key)) {
        throw new Error("argument " + JSON.stringify(key) + " is not declared by workflow " + JSON.stringify(saved.name));
      }
    }
    return Object.fromEntries(values);
  }

  writeDraft(name: string, script: string): string {
    const dir = this.draftsDir();
    fs.mkdirSync(dir, { recursive: true });
    const safe = name.replace(/[^\w.-]+/g, "-").slice(0, 40) || "workflow";
    // a fast machine writes two drafts inside the same millisecond: add randomness
    const stamp = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
    const file = path.join(dir, safe + "-" + stamp + ".ts");
    fs.writeFileSync(file, script, "utf8");
    return file;
  }
}
