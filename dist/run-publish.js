import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { exportMarkdown, exportRun, localArtifact, publishedArtifacts } from "./run-export.js";
import { sha256 } from "./util.js";
function destinationPath(destination, run) {
    if (!path.isAbsolute(destination))
        throw new Error("The publication destination must be an absolute path.");
    const resolved = path.resolve(destination);
    let parent;
    try {
        parent = fs.realpathSync(path.dirname(resolved));
        if (!fs.statSync(parent).isDirectory())
            throw new Error("Not a directory.");
    }
    catch (error) {
        throw new Error("The publication destination parent must be an existing directory.", { cause: error });
    }
    const target = path.join(parent, path.basename(resolved));
    const history = fs.realpathSync(path.dirname(run.dir));
    const relative = path.relative(history, target);
    if (!relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))) {
        throw new Error("The publication destination cannot be inside run history.");
    }
    if (fs.lstatSync(target, { throwIfNoEntry: false }))
        throw new Error("The publication destination already exists.");
    return target;
}
function shareableReport(run, include, attachments) {
    const original = exportRun(run, false);
    const { id, status, createdAt, startedAt, finishedAt, durationMs } = original.run;
    const roots = [run.meta.workspace, path.dirname(path.dirname(run.dir)), run.dir];
    const paths = [...new Set(roots.flatMap((root) => [root, root.replaceAll("\\", "/")]))]
        .filter((root) => root.length > 1).sort((a, b) => b.length - a.length);
    const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const localPaths = new RegExp(paths.map(escape).join("|"), process.platform === "win32" ? "gi" : "g");
    const text = (value) => value.replace(localPaths, "[local path]")
        .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]");
    const sanitize = (value) => {
        if (typeof value === "string")
            return text(value);
        if (Array.isArray(value))
            return value.map(sanitize);
        if (!value || typeof value !== "object")
            return value;
        return Object.fromEntries(Object.entries(value).map(([key, child]) => [text(key),
            /password|passwd|secret|token|credential|api[-_]?key|authorization|cookie/i.test(key) ? "[redacted]" : sanitize(child),
        ]));
    };
    return {
        run: { id, status, createdAt, startedAt, finishedAt, durationMs },
        ...(include.includes("result") && original.result !== undefined ? { result: sanitize(original.result) } : {}),
        ...(include.includes("reports") ? { reports: sanitize(original.reports) } : {}),
        ...(attachments.length ? { artifacts: attachments.map(({ path, attachment }) => ({ path, ...attachment })) } : {}),
    };
}
function hashAttachment(source, copy, id) {
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(64 * 1024);
    let bytes = 0;
    let input;
    let output;
    try {
        input = fs.openSync(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
        if (!fs.fstatSync(input).isFile())
            throw new Error("Not a regular file.");
        if (copy)
            output = fs.openSync(copy, "wx", 0o600);
        for (let count = fs.readSync(input, buffer); count > 0; count = fs.readSync(input, buffer)) {
            const chunk = buffer.subarray(0, count);
            bytes += count;
            hash.update(chunk);
            if (output !== undefined)
                fs.writeFileSync(output, chunk);
        }
    }
    catch (error) {
        throw new Error(`Attachment ${id} is unavailable.`, { cause: error });
    }
    finally {
        if (input !== undefined)
            fs.closeSync(input);
        if (output !== undefined)
            fs.closeSync(output);
    }
    return { bytes, sha256: hash.digest("hex") };
}
function attachmentFiles(run, selections, scratch) {
    const records = publishedArtifacts(run);
    const files = [];
    const selected = new Set();
    for (const selection of selections) {
        const versioned = /^(.*):([1-9]\d*)$/.exec(selection);
        const id = versioned?.[1] ?? selection;
        const version = versioned ? Number(versioned[2]) : undefined;
        const artifact = records.findLast((record) => record.id === id && (version === undefined || record.version === version));
        if (!artifact)
            throw new Error(`Attachment ${selection} was not published by this run.`);
        if (selected.has(artifact))
            continue;
        selected.add(artifact);
        const source = localArtifact(run, artifact);
        if (!source)
            throw new Error(`Attachment ${selection} is unavailable.`);
        const extension = path.extname(source.name).toLowerCase();
        const relative = `attachments/${String(files.length + 1).padStart(3, "0")}${/^\.[a-z0-9]{1,10}$/.test(extension) ? extension : ".bin"}`;
        const attachment = { id, version: artifact.version };
        files.push({ path: relative, ...hashAttachment(source.file, scratch ? path.join(scratch, relative) : undefined, id), attachment });
    }
    return files;
}
function removeTemp(parent, directory) {
    if (fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() && path.dirname(fs.realpathSync(directory)) === parent) {
        fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
}
function setSharePermissions(directory, mode) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const child = path.join(directory, entry.name);
        if (entry.isDirectory())
            setSharePermissions(child, mode);
        else
            fs.chmodSync(child, mode & 0o644);
    }
    fs.chmodSync(directory, mode);
}
function installBundle(scratch, destination) {
    const parent = path.dirname(destination);
    // Preserve the share's read/traverse access and setgid group, without adding write access for peers.
    const mode = process.platform === "win32" ? undefined : 0o700 | (fs.statSync(parent).mode & 0o2055);
    const staged = fs.mkdtempSync(path.join(parent, ".workflow-publish-"));
    try {
        for (const name of fs.readdirSync(scratch)) {
            fs.cpSync(path.join(scratch, name), path.join(staged, name), { recursive: true, force: false, errorOnExist: true });
        }
        if (mode !== undefined)
            setSharePermissions(staged, mode);
        try {
            fs.mkdirSync(destination);
        }
        catch (error) {
            if (error.code === "EEXIST")
                throw new Error("The publication destination already exists.", { cause: error });
            throw error;
        }
        try {
            if (mode !== undefined)
                fs.chmodSync(destination, mode);
            // The exclusive reservation keeps an existing destination intact on every platform.
            fs.renameSync(staged, path.join(destination, "bundle"));
        }
        catch (error) {
            try {
                fs.rmdirSync(destination);
            }
            catch { /* Preserve any files another process has placed here. */ }
            throw error;
        }
    }
    finally {
        removeTemp(parent, staged);
    }
}
export function publishRun(run, options) {
    const { confirmation, format, include } = options;
    if (format !== "json" && format !== "markdown")
        throw new Error("Publication format must be json or markdown.");
    if (include.some((name) => name !== "result" && name !== "reports"))
        throw new Error("Publication --include must be result or reports.");
    const destination = destinationPath(options.destination, run);
    const temporary = fs.realpathSync(os.tmpdir());
    const scratch = confirmation === undefined ? undefined : fs.mkdtempSync(path.join(temporary, "wf-publish-private-"));
    try {
        if (scratch && options.attachments.length)
            fs.mkdirSync(path.join(scratch, "attachments"));
        const attachments = attachmentFiles(run, options.attachments, scratch);
        const data = shareableReport(run, include, attachments);
        const report = format === "markdown" ? exportMarkdown(data) : JSON.stringify(data, null, 2) + "\n";
        const reportPath = format === "markdown" ? "report.md" : "report.json";
        const manifest = {
            schemaVersion: 1,
            runId: run.id,
            format,
            files: [{ path: reportPath, bytes: Buffer.byteLength(report), sha256: sha256(report) }, ...attachments],
        };
        const digest = sha256(JSON.stringify([destination, [...new Set(include)].sort(), manifest]));
        if (scratch === undefined)
            return { published: false, destination, manifest, report, confirmation: digest };
        if (confirmation !== digest)
            throw new Error("The publication confirmation is stale. Review a new preview.");
        fs.writeFileSync(path.join(scratch, reportPath), report);
        fs.writeFileSync(path.join(scratch, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
        installBundle(scratch, destination);
        return { published: true, destination, manifest, confirmation: digest };
    }
    finally {
        if (scratch)
            removeTemp(temporary, scratch);
    }
}
