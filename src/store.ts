import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface SavedArgDecl {
  type: "string" | "number" | "boolean" | "json";
  description: string;
  required?: boolean;
  default?: unknown;
}

export interface SavedWorkflow {
  name: string;
  description: string;
  whenToUse?: string;
  args?: Record<string, SavedArgDecl>;
  script: string;
  scope: "project" | "global";
  file: string;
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

  save(input: {
    name: string;
    description: string;
    whenToUse?: string;
    args?: Record<string, SavedArgDecl>;
    script: string;
    scope: "project" | "global";
    overwrite?: boolean;
  }): SavedWorkflow {
    if (!/^[\w.-]{1,64}$/.test(input.name)) {
      throw new Error(`saved workflow name must be 1-64 chars of letters, digits, dot, dash, underscore`);
    }
    const dir = input.scope === "project" ? this.projectSavedDir() : this.globalSavedDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${input.name}.json`);
    if (fs.existsSync(file) && !input.overwrite) {
      throw new Error(`a saved workflow named "${input.name}" already exists (${input.scope}); pass overwrite: true to replace it`);
    }
    const record = {
      name: input.name,
      description: input.description,
      whenToUse: input.whenToUse,
      args: input.args,
      script: input.script,
    };
    fs.writeFileSync(file, JSON.stringify(record, null, 2), "utf8");
    return { ...record, scope: input.scope, file };
  }

  list(): { workflows: SavedWorkflow[]; invalid: string[] } {
    const out = new Map<string, SavedWorkflow>();
    const invalid: string[] = [];
    // project shadows global with the same name
    for (const scope of ["global", "project"] as const) {
      const dir = scope === "project" ? this.projectSavedDir() : this.globalSavedDir();
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir)) {
        if (!entry.endsWith(".json")) continue;
        const file = path.join(dir, entry);
        try {
          const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<SavedWorkflow>;
          if (!parsed.name || !parsed.description || typeof parsed.script !== "string") {
            throw new Error("missing name/description/script");
          }
          out.set(parsed.name, { ...(parsed as SavedWorkflow), scope, file });
        } catch (err) {
          invalid.push(`${file}: ${(err as Error).message}`);
        }
      }
    }
    return { workflows: [...out.values()].sort((a, b) => a.name.localeCompare(b.name)), invalid };
  }

  get(name: string, scope?: "project" | "global"): SavedWorkflow {
    const dirs = scope ? [scope === "project" ? this.projectSavedDir() : this.globalSavedDir()] : [this.projectSavedDir(), this.globalSavedDir()];
    for (const dir of dirs) {
      const file = path.join(dir, `${name}.json`);
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as SavedWorkflow;
        return { ...parsed, scope: scope ?? (dir === this.projectSavedDir() ? "project" : "global"), file };
      }
    }
    throw new Error(`no saved workflow named "${name}"${scope ? ` in scope ${scope}` : ""}`);
  }

  /** Validate tool-call args against the saved workflow's declarations. */
  validateArgs(saved: SavedWorkflow, args: Record<string, unknown>): void {
    const decls = saved.args ?? {};
    for (const [key, decl] of Object.entries(decls)) {
      const value = args[key] ?? decl.default;
      if (value === undefined) {
        if (decl.required) throw new Error(`missing required argument "${key}": ${decl.description}`);
        continue;
      }
      if (decl.type === "json") continue;
      if (decl.type === "string" && typeof value !== "string") throw new Error(`argument "${key}" must be a string`);
      if (decl.type === "number" && typeof value !== "number") throw new Error(`argument "${key}" must be a number`);
      if (decl.type === "boolean" && typeof value !== "boolean") throw new Error(`argument "${key}" must be a boolean`);
    }
    for (const key of Object.keys(args)) {
      if (!(key in decls)) throw new Error(`argument "${key}" is not declared by workflow "${saved.name}"`);
    }
  }

  writeDraft(name: string, script: string): string {
    const dir = this.draftsDir();
    fs.mkdirSync(dir, { recursive: true });
    const safe = name.replace(/[^\w.-]+/g, "-").slice(0, 40) || "workflow";
    // a fast machine writes two drafts inside the same millisecond: add randomness
    const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const file = path.join(dir, `${safe}-${stamp}.ts`);
    fs.writeFileSync(file, script, "utf8");
    return file;
  }
}
