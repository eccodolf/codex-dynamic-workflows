import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { compileWorkflow } from "./compiler.js";
const MAX_WORKFLOW_BYTES = 1024 * 1024;
const ZCODE_HEADER = "/* zcode-workflow";
function readWorkflow(file) {
    const stats = statSync(file);
    if (!stats.isFile())
        throw new Error("Expected a regular file.");
    if (stats.size > MAX_WORKFLOW_BYTES)
        throw new Error("Workflow source exceeds 1 MiB.");
    const descriptor = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
        if (!fstatSync(descriptor).isFile())
            throw new Error("Expected a regular file.");
        const buffer = Buffer.allocUnsafe(MAX_WORKFLOW_BYTES + 1);
        let size = 0;
        while (size < buffer.length) {
            const count = readSync(descriptor, buffer, size, buffer.length - size, null);
            if (count === 0)
                break;
            size += count;
        }
        if (size > MAX_WORKFLOW_BYTES)
            throw new Error("Workflow source exceeds 1 MiB.");
        return buffer.toString("utf8", 0, size);
    }
    finally {
        closeSync(descriptor);
    }
}
function invalid(file, format, message, line = 0) {
    const diagnostic = { file, line, col: line === 0 ? 0 : 1, category: "error", message };
    return { ok: false, file, format, diagnostics: [diagnostic] };
}
export function checkWorkflow(input) {
    const file = resolve(input);
    const format = file.toLowerCase().endsWith(".dwf.ts") ? "zcode-typescript-body" : "typescript";
    let source;
    try {
        source = readWorkflow(file);
    }
    catch (error) {
        return invalid(file, format, `Cannot read workflow file. ${error.message}`);
    }
    if (format === "zcode-typescript-body") {
        const lines = source.split("\n");
        const start = lines.findIndex((line) => line.trim() !== "");
        if (start < 0 || lines[start].trim() !== ZCODE_HEADER) {
            return invalid(file, format, `Missing ZCode frontmatter. Expected ${ZCODE_HEADER} on the first nonblank line.`, Math.max(1, start + 1));
        }
        const end = lines.findIndex((line, index) => index > start && line.trim() === "*/");
        if (end < 0)
            return invalid(file, format, "Unterminated ZCode frontmatter. Close the metadata block with */ on its own line.", start + 1);
        // Blank out metadata lines so parser and type checker positions remain in file coordinates.
        source = "\n".repeat(end + 1) + lines.slice(end + 1).join("\n");
    }
    try {
        const result = compileWorkflow(file, source, "run");
        return {
            ok: result.ok, file, format,
            diagnostics: result.diagnostics.map((diagnostic) => diagnostic.file === "/__wf_script__.ts" ? { ...diagnostic, file } : diagnostic),
            phases: result.phases, agents: result.agentNames, commands: result.commands, models: result.models, holes: result.holes,
            hint: !result.ok && format === "zcode-typescript-body"
                ? "Only the Codex-compatible TypeScript body is checked. Adapt unsupported ZCode DSL calls to the Codex workflow API."
                : undefined,
        };
    }
    catch (error) {
        return invalid(file, format, `Cannot compile workflow. ${error.message}`);
    }
}
