import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { hasNonlinearFlow, LINEAR_WORKFLOW } from "./compiler.js";
function record(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function checkName(name) {
    if (!/^[\w.-]{1,64}$/.test(name)) {
        throw new Error("saved workflow name must be 1-64 chars of letters, digits, dot, dash, underscore");
    }
}
function checkArgValue(value, type, label) {
    if (type === "json") {
        try {
            JSON.stringify(value, (_, item) => {
                if (typeof item === "function" || typeof item === "undefined" || typeof item === "symbol" ||
                    typeof item === "number" && !Number.isFinite(item))
                    throw new Error("non-JSON value");
                return item;
            });
            return;
        }
        catch {
            throw new Error(label + " must be valid JSON");
        }
    }
    if (typeof value !== type || type === "number" && !Number.isFinite(value)) {
        throw new Error(label + " must be a " + type);
    }
}
function definition(input) {
    if (!record(input) || typeof input.name !== "string" || typeof input.description !== "string" ||
        typeof input.script !== "string" || input.whenToUse !== undefined && typeof input.whenToUse !== "string") {
        throw new Error("saved workflow must have a name, description and script");
    }
    checkName(input.name);
    const sourceRunId = input.sourceRunId;
    if (sourceRunId !== undefined && (typeof sourceRunId !== "string" || !/^wf-[a-z0-9]+-[a-z0-9]+$/.test(sourceRunId))) {
        throw new Error("invalid saved workflow source run id");
    }
    let args;
    if (input.args !== undefined) {
        if (!record(input.args))
            throw new Error("saved workflow arguments must be an object");
        const declarations = [];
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
            if (defaultValue !== undefined)
                checkArgValue(defaultValue, type, "default for argument " + JSON.stringify(key));
            declarations.push([key, { type, description: decl.description, ...(required === undefined ? {} : { required }),
                    ...(defaultValue === undefined ? {} : { default: defaultValue }) }]);
        }
        args = Object.fromEntries(declarations);
    }
    return { name: input.name, description: input.description, script: input.script, whenToUse: input.whenToUse, sourceRunId, args };
}
function checkSelection(saved, expected) {
    if (expected.expectedId !== undefined && expected.expectedId !== saved?.id) {
        throw new Error("saved workflow identity changed since selection");
    }
    if (expected.expectedRevision !== undefined && expected.expectedRevision !== saved?.revision) {
        throw new Error("saved workflow revision changed since selection");
    }
}
function writeDefinition(saved) {
    const temp = saved.file + "." + randomUUID() + ".tmp";
    const data = { version: 1, id: saved.id, revision: saved.revision, ...definition(saved) };
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
        try {
            fs.writeFileSync(fd, JSON.stringify(data, null, 2) + "\n", "utf8");
        }
        finally {
            fs.closeSync(fd);
        }
        fs.renameSync(temp, saved.file);
    }
    finally {
        fs.rmSync(temp, { force: true });
    }
}
function withDefinitionLocks(files, action) {
    const locks = [];
    try {
        for (const file of [...new Set(files)].sort()) {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const lock = file + ".lock";
            let fd;
            try {
                fd = fs.openSync(lock, "wx", 0o600);
            }
            catch (error) {
                if (error.code === "EEXIST")
                    throw new Error("saved workflow is being updated: " + file);
                throw error;
            }
            locks.push(lock);
            fs.closeSync(fd);
        }
        return action();
    }
    finally {
        for (const lock of locks.reverse())
            fs.rmSync(lock, { force: true });
    }
}
export class Store {
    workspace;
    constructor(workspace) {
        this.workspace = workspace;
    }
    projectSavedDir() {
        return path.join(this.workspace, ".codex-workflow", "saved");
    }
    globalSavedDir() {
        const home = process.env.CODEX_WF_HOME || path.join(os.homedir(), ".codex-workflow");
        return path.join(home, "saved");
    }
    draftsDir() {
        return path.join(this.workspace, ".codex-workflow", "drafts");
    }
    savedDir(scope) {
        if (scope === "project")
            return this.projectSavedDir();
        if (scope === "global")
            return this.globalSavedDir();
        throw new Error("saved workflow scope must be project or global");
    }
    savedFile(name, scope) {
        checkName(name);
        return path.join(this.savedDir(scope), name + ".json");
    }
    readSaved(file, scope) {
        const info = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!info)
            return undefined;
        if (!info.isFile())
            throw new Error("saved workflow must be a regular file: " + file);
        const contents = fs.readFileSync(file, "utf8");
        const data = JSON.parse(contents);
        const workflow = definition(data);
        if (path.basename(file, ".json") !== workflow.name)
            throw new Error("saved workflow name does not match the filename");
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
    previewDefinition(input) {
        return definition(input);
    }
    save(input) {
        const workflow = definition(input);
        if (!hasNonlinearFlow(workflow.script))
            throw new Error(LINEAR_WORKFLOW);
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
    list(scope) {
        const out = new Map();
        const invalid = [];
        const scopes = !scope || scope === "all" ? ["global", "project"] : [scope];
        for (const currentScope of scopes) {
            const dir = this.savedDir(currentScope);
            if (!fs.existsSync(dir))
                continue;
            for (const entry of fs.readdirSync(dir)) {
                if (!entry.endsWith(".json"))
                    continue;
                const file = path.join(dir, entry);
                try {
                    const saved = this.readSaved(file, currentScope);
                    if (saved)
                        out.set(scope === "all" ? currentScope + "/" + saved.name : saved.name, saved);
                }
                catch (error) {
                    invalid.push(file + ": " + error.message);
                }
            }
        }
        return { workflows: [...out.values()].sort((a, b) => a.name.localeCompare(b.name)), invalid };
    }
    get(name, scope, expected) {
        const scopes = scope ? [scope] : ["project", "global"];
        for (const currentScope of scopes) {
            const result = this.readSaved(this.savedFile(name, currentScope), currentScope);
            if (result) {
                if (expected)
                    checkSelection(result, expected);
                return result;
            }
        }
        throw new Error("no saved workflow named " + JSON.stringify(name) + (scope ? " in scope " + scope : ""));
    }
    getSelected(input) {
        if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
            throw new Error("select a valid saved workflow revision first");
        }
        const selected = this.get(input.name, input.scope);
        checkSelection(selected, input);
        return selected;
    }
    move(input) {
        const from = this.savedFile(input.name, input.scope);
        const name = input.targetName ?? input.name;
        const file = this.savedFile(name, input.toScope);
        return withDefinitionLocks([from, file], () => {
            const old = this.getSelected(input);
            if (from === file)
                return old;
            if (fs.lstatSync(file, { throwIfNoEntry: false })) {
                throw new Error("a saved workflow named " + JSON.stringify(name) + " already exists (" + input.toScope + ")");
            }
            const moved = { ...old, name, revision: old.revision + 1, file, scope: input.toScope };
            writeDefinition(moved);
            try {
                fs.unlinkSync(from);
            }
            catch (error) {
                fs.unlinkSync(file);
                throw error;
            }
            return moved;
        });
    }
    remove(input) {
        const file = this.savedFile(input.name, input.scope);
        return withDefinitionLocks([file], () => {
            const selected = this.getSelected(input);
            fs.unlinkSync(file);
            return selected;
        });
    }
    exportDefinition(name, scope) {
        return { format: "codex-dynamic-workflow", version: 1, workflow: definition(this.get(name, scope)) };
    }
    importDefinition(bundle, options) {
        if (!record(bundle) || bundle.format !== "codex-dynamic-workflow" || bundle.version !== 1) {
            throw new Error("unsupported saved workflow bundle format or version");
        }
        const workflow = definition(bundle.workflow);
        return this.save({ ...workflow, ...options, name: options.name ?? workflow.name });
    }
    /** Validate the arguments and resolve defaults for the actual run. */
    validateArgs(saved, args) {
        const decls = saved.args ?? {};
        const values = [];
        for (const [key, decl] of Object.entries(decls)) {
            const value = Object.hasOwn(args, key) ? args[key] : decl.default;
            if (value === undefined) {
                if (decl.required)
                    throw new Error("missing required argument " + JSON.stringify(key) + ": " + decl.description);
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
    writeDraft(name, script) {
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
