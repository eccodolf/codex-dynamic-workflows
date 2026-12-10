import * as fs from "node:fs";
import * as path from "node:path";
import { pipeline } from "node:stream";
import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { listRunPage, projectKey, resolveProjectPath } from "./history.js";
import { Store } from "./store.js";
import { PANEL_HTML, PANEL_CSS, PANEL_SCRIPT, PANEL_ICON } from "./panel.js";
import { exportMarkdown, exportRun, localArtifact, publishedArtifacts } from "./run-export.js";
const RUN_ID = /^wf-[a-z0-9-]+$/;
const SNAPSHOT_POLL_MS = 1000;
const HEARTBEAT_MS = 15000;
const ARTIFACT_PREVIEW_LIMIT = 1024 * 1024;
const HTML_ARTIFACT = /\.html?$/i;
const TEXT_ARTIFACT = /\.(?:txt|md|markdown|csv|tsv|json|jsonl|log|html?|xml|ya?ml|svg)$/i;
/** Read-only, session-scoped loopback viewer. File access is limited to published artifacts. */
export class WorkflowViewer {
    engine;
    server;
    starting;
    origin = "";
    projectTokens = new Map();
    clients = new Set();
    constructor(engine) {
        this.engine = engine;
    }
    async open(runId) {
        if (!RUN_ID.test(runId))
            throw new Error("Invalid workflow run id.");
        const project = projectKey(this.engine.getRun(runId).meta.workspace);
        const origin = await this.start();
        let token = this.projectTokens.get(project);
        if (!token) {
            token = randomBytes(32).toString("hex");
            this.projectTokens.set(project, token);
        }
        return `${origin}/#${new URLSearchParams({ run: runId, token })}`;
    }
    start() {
        if (this.starting)
            return this.starting;
        this.starting = new Promise((resolve, reject) => {
            const server = createServer((req, res) => this.handle(req, res));
            this.server = server;
            server.on("error", (err) => { this.starting = undefined; reject(err); });
            server.listen(0, "127.0.0.1", () => {
                const address = server.address();
                if (!address || typeof address === "string") {
                    reject(new Error("Could not bind workflow viewer."));
                    return;
                }
                this.origin = `http://127.0.0.1:${address.port}`;
                server.unref();
                resolve(this.origin);
            });
        });
        return this.starting;
    }
    handle(req, res) {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
        if (req.headers.host !== new URL(this.origin).host || (req.headers.origin && req.headers.origin !== this.origin)) {
            this.error(res, 403, "Foreign hosts and origins are not allowed.");
            return;
        }
        if (req.method !== "GET") {
            res.setHeader("Allow", "GET");
            this.error(res, 405, "This viewer is read-only.");
            return;
        }
        try {
            const url = new URL(req.url ?? "/", this.origin);
            const assets = {
                "/": ["text/html; charset=utf-8", PANEL_HTML],
                "/app.css": ["text/css; charset=utf-8", PANEL_CSS],
                "/app.js": ["text/javascript; charset=utf-8", PANEL_SCRIPT],
                "/favicon.svg": ["image/svg+xml", PANEL_ICON],
            };
            const asset = Object.hasOwn(assets, url.pathname) ? assets[url.pathname] : undefined;
            if (asset) {
                res.setHeader("Content-Type", asset[0]);
                res.end(asset[1]);
                return;
            }
            if (!["/api/snapshot", "/api/output", "/api/artifact", "/api/artifact/html", "/api/export", "/api/history", "/api/saved", "/events"].includes(url.pathname)) {
                this.error(res, 404, "Not found.");
                return;
            }
            const supplied = url.searchParams.get("token") ?? req.headers.authorization?.replace(/^Bearer /, "") ?? "";
            const project = /^[a-f0-9]{64}$/.test(supplied)
                ? [...this.projectTokens].find(([, token]) => timingSafeEqual(Buffer.from(supplied), Buffer.from(token)))?.[0]
                : undefined;
            if (!project) {
                this.error(res, 401, "Open the private link returned by workflow_view.");
                return;
            }
            const id = url.searchParams.get("run") ?? "";
            if (!RUN_ID.test(id)) {
                this.error(res, 400, "Invalid workflow run id.");
                return;
            }
            const run = this.projectRun(id, project);
            if (!run) {
                this.error(res, 404, "Workflow run not found in this project.");
                return;
            }
            if (url.pathname === "/api/snapshot") {
                res.setHeader("Content-Type", "application/json; charset=utf-8");
                res.end(JSON.stringify(this.snapshot(run)));
            }
            else if (url.pathname === "/api/output") {
                const after = Number(url.searchParams.get("after") ?? 0);
                const limit = Number(url.searchParams.get("limit") ?? 200);
                const askId = url.searchParams.get("ask") ?? undefined;
                if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500 || (askId !== undefined && !/^ask-[a-f0-9]{24}$/.test(askId))) {
                    this.error(res, 400, "Invalid output cursor, limit or ask id.");
                    return;
                }
                res.setHeader("Content-Type", "application/json; charset=utf-8");
                res.end(JSON.stringify(run.agentOutput({ after, limit, askId })));
            }
            else if (url.pathname === "/api/artifact" || url.pathname === "/api/artifact/html") {
                const renderHtml = url.pathname === "/api/artifact/html";
                if (renderHtml && req.headers["sec-fetch-dest"] !== "iframe") {
                    this.error(res, 403, "Open the HTML preview from the viewer.");
                    return;
                }
                this.artifact(run, url.searchParams, res, renderHtml);
            }
            else if (url.pathname === "/api/export") {
                this.export(run, url.searchParams, res);
            }
            else if (url.pathname === "/api/history") {
                this.history(run, project, url.searchParams, res);
            }
            else if (url.pathname === "/api/saved") {
                this.saved(run, project, url.searchParams, res);
            }
            else {
                if (this.clients.size >= 32) {
                    this.error(res, 429, "Too many open viewers.");
                    return;
                }
                this.stream(run, project, res);
            }
        }
        catch {
            if (res.headersSent)
                res.destroy();
            else
                this.error(res, 500, "Could not read workflow state.");
        }
    }
    projectRun(id, project) {
        if (!id || !RUN_ID.test(id))
            return undefined;
        try {
            const run = this.engine.getRun(id);
            return projectKey(run.meta.workspace) === project ? run : undefined;
        }
        catch {
            return undefined;
        }
    }
    snapshot(run) {
        const artifactVersions = publishedArtifacts(run).flatMap(({ id, version, path }) => path ? [{ id, version, preview: TEXT_ARTIFACT.test(path), html: HTML_ARTIFACT.test(path) }] : []);
        const project = projectKey(run.meta.workspace);
        const linked = (id) => {
            const sibling = this.projectRun(id, project);
            return sibling && { id: sibling.id, name: sibling.meta.name };
        };
        return {
            ...run.snapshot(),
            artifactVersions,
            lineage: { predecessor: linked(run.meta.supersedes), successor: linked(run.meta.supersededBy) },
        };
    }
    history(run, project, params, res) {
        const after = params.get("after") ?? undefined;
        if (after !== undefined && !this.projectRun(after, project)) {
            this.error(res, 400, "Invalid project history cursor.");
            return;
        }
        try {
            const result = listRunPage(this.engine, {
                project: run.meta.workspace,
                name: params.get("name") ?? undefined,
                status: params.get("status") || undefined,
                limit: Number(params.get("limit") ?? 20),
                after,
            });
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.end(JSON.stringify(result));
        }
        catch (error) {
            this.error(res, 400, error.message);
        }
    }
    saved(run, project, params, res) {
        const store = new Store(run.meta.workspace);
        let projectCatalog = false;
        try {
            const relative = path.relative(project, resolveProjectPath(store.projectSavedDir()));
            projectCatalog = relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
        }
        catch { /* Missing project catalog or one that cannot be inspected. */ }
        const name = params.get("name");
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        if (name === null) {
            const { workflows } = store.list(projectCatalog ? "all" : "global");
            res.end(JSON.stringify({ workflows: workflows.map(({ id, name, revision, scope, description }) => ({ id, name, revision, scope, description })) }));
            return;
        }
        const scope = params.get("scope"), id = params.get("id"), revision = Number(params.get("revision"));
        if ((scope !== "global" && scope !== "project") || !id || !Number.isSafeInteger(revision) || revision < 1) {
            this.error(res, 400, "Select a saved workflow name, scope, id and revision.");
            return;
        }
        if (scope === "project" && !projectCatalog) {
            this.error(res, 404, "Saved workflow not available.");
            return;
        }
        try {
            const saved = store.get(name, scope, { expectedId: id, expectedRevision: revision });
            const { description, whenToUse, script, args } = saved;
            res.end(JSON.stringify({ workflow: { id, name, revision, scope, description, whenToUse, script, args } }));
        }
        catch {
            this.error(res, 404, "Saved workflow not available at the selected revision. Refresh the catalog.");
        }
    }
    artifact(run, params, res, renderHtml) {
        const id = params.get("id"), requestedVersion = params.get("version");
        const version = requestedVersion === null ? undefined : Number(requestedVersion);
        const mode = params.get("mode") ?? "preview";
        const download = mode === "download" && !renderHtml;
        if (!id || (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) || (mode !== "preview" && !download)) {
            this.error(res, 400, "Invalid artifact id, version or mode.");
            return;
        }
        const published = publishedArtifacts(run).findLast((entry) => entry.id === id && (version === undefined || entry.version === version));
        const artifact = published && localArtifact(run, published);
        if (!artifact) {
            this.error(res, 404, "Published artifact file not available.");
            return;
        }
        const supported = renderHtml ? HTML_ARTIFACT : TEXT_ARTIFACT;
        if (!download && !supported.test(artifact.name)) {
            this.error(res, 415, "This file is not available in this preview.");
            return;
        }
        if (!download && artifact.size > ARTIFACT_PREVIEW_LIMIT) {
            this.error(res, 413, "This file is too large to preview. Download it instead.");
            return;
        }
        let descriptor;
        try {
            descriptor = fs.openSync(artifact.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
        }
        catch {
            this.error(res, 404, "Published artifact file not available.");
            return;
        }
        res.setHeader("Content-Security-Policy", renderHtml
            ? "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'; form-action 'none'; base-uri 'none'"
            : "sandbox; default-src 'none'; frame-ancestors 'none'");
        if (renderHtml) {
            res.setHeader("X-DNS-Prefetch-Control", "off");
            res.setHeader("Content-Type", "text/html; charset=utf-8");
        }
        else if (download) {
            const fileName = encodeURIComponent(artifact.name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
            res.setHeader("Content-Type", "application/octet-stream");
            res.setHeader("Content-Disposition", "attachment; filename*=UTF-8''" + fileName);
        }
        else
            res.setHeader("Content-Type", "text/plain; charset=utf-8");
        pipeline(fs.createReadStream(artifact.file, { fd: descriptor, end: download ? undefined : ARTIFACT_PREVIEW_LIMIT - 1 }), res, () => undefined);
    }
    export(run, params, res) {
        const format = params.get("format");
        const includeOutput = params.get("include_output");
        if ((format !== "json" && format !== "markdown") || (includeOutput !== null && includeOutput !== "true")) {
            this.error(res, 400, "Invalid run export format or output option.");
            return;
        }
        const report = exportRun(run, includeOutput === "true");
        const markdown = format === "markdown";
        res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; frame-ancestors 'none'");
        res.setHeader("Content-Type", markdown ? "text/markdown; charset=utf-8" : "application/json; charset=utf-8");
        res.setHeader("Content-Disposition", 'attachment; filename="' + run.id + (markdown ? ".md" : ".json") + '"');
        res.end(markdown ? exportMarkdown(report) : JSON.stringify(report, null, 2));
    }
    stream(run, project, res) {
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders();
        let scheduled;
        let serial = 0;
        let lastSnapshot;
        let nextHeartbeat = Date.now() + HEARTBEAT_MS;
        const send = () => {
            if (res.writableLength > 1024 * 1024) {
                res.end();
                return;
            }
            try {
                const current = this.engine.getRun(run.id);
                if (projectKey(current.meta.workspace) !== project) {
                    res.end();
                    return;
                }
                if (current !== run) {
                    unwatch();
                    run = current;
                    unwatch = watch(run);
                }
                const snapshot = JSON.stringify(this.snapshot(run));
                if (snapshot === lastSnapshot)
                    return;
                res.write(`id: ${++serial}\nevent: snapshot\ndata: ${snapshot}\n\n`);
                lastSnapshot = snapshot;
                nextHeartbeat = Date.now() + HEARTBEAT_MS;
            }
            catch {
                // A different MCP may be updating the files. Retry on the next poll.
                if (lastSnapshot === undefined)
                    res.end();
            }
        };
        const change = () => {
            if (scheduled)
                return;
            scheduled = setTimeout(() => { scheduled = undefined; send(); }, 40);
            scheduled.unref();
        };
        const watch = (source) => {
            source.events.on("change", change);
            source.events.on("activity", change);
            return () => {
                source.events.removeListener("change", change);
                source.events.removeListener("activity", change);
            };
        };
        let unwatch = watch(run);
        const poll = setInterval(() => {
            if (!run.isLive() && !scheduled)
                send();
            if (!res.writableEnded && Date.now() >= nextHeartbeat) {
                res.write(": keep-alive\n\n");
                nextHeartbeat = Date.now() + HEARTBEAT_MS;
            }
        }, SNAPSHOT_POLL_MS);
        poll.unref();
        const client = {
            response: res,
            cleanup: () => {
                clearTimeout(scheduled);
                clearInterval(poll);
                unwatch();
                this.clients.delete(client);
            },
        };
        this.clients.add(client);
        res.once("close", client.cleanup);
        send();
    }
    error(res, status, message) {
        res.statusCode = status;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ error: message }));
    }
    async close() {
        for (const client of [...this.clients]) {
            client.cleanup();
            client.response.end();
        }
        const server = this.server;
        this.server = undefined;
        this.starting = undefined;
        if (server)
            await new Promise((resolve) => server.close(() => resolve()));
    }
}
