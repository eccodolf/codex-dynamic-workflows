import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { PANEL_HTML, PANEL_CSS, PANEL_SCRIPT, PANEL_ICON } from "./panel.js";
const RUN_ID = /^wf-[a-z0-9-]+$/;
/** Read-only, session-scoped loopback viewer. No filesystem routes or execution endpoints. */
export class WorkflowViewer {
    engine;
    server;
    starting;
    origin = "";
    token = randomBytes(32).toString("hex");
    clients = new Set();
    constructor(engine) {
        this.engine = engine;
    }
    async open(runId) {
        if (!RUN_ID.test(runId))
            throw new Error("Invalid workflow run id.");
        this.engine.getRun(runId);
        const origin = await this.start();
        return `${origin}/#${new URLSearchParams({ run: runId, token: this.token })}`;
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
        res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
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
            if (!["/api/snapshot", "/api/output", "/events"].includes(url.pathname)) {
                this.error(res, 404, "Not found.");
                return;
            }
            const supplied = url.searchParams.get("token") ?? req.headers.authorization?.replace(/^Bearer /, "") ?? "";
            if (!/^[a-f0-9]{64}$/.test(supplied) || !timingSafeEqual(Buffer.from(supplied), Buffer.from(this.token))) {
                this.error(res, 401, "Open the private link returned by workflow_view.");
                return;
            }
            const id = url.searchParams.get("run") ?? "";
            if (!RUN_ID.test(id)) {
                this.error(res, 400, "Invalid workflow run id.");
                return;
            }
            let run;
            try {
                run = this.engine.getRun(id);
            }
            catch {
                this.error(res, 404, "Workflow run not found.");
                return;
            }
            if (url.pathname === "/api/snapshot") {
                res.setHeader("Content-Type", "application/json; charset=utf-8");
                res.end(JSON.stringify(run.snapshot()));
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
            else {
                if (this.clients.size >= 32) {
                    this.error(res, 429, "Too many open viewers.");
                    return;
                }
                this.stream(run, res);
            }
        }
        catch {
            if (res.headersSent)
                res.destroy();
            else
                this.error(res, 500, "Could not read workflow state.");
        }
    }
    stream(run, res) {
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders();
        let scheduled;
        let serial = 0;
        const send = () => {
            scheduled = undefined;
            try {
                if (res.writableLength > 1024 * 1024) {
                    res.end();
                    return;
                }
                res.write(`id: ${++serial}\nevent: snapshot\ndata: ${JSON.stringify(run.snapshot())}\n\n`);
            }
            catch {
                res.end();
            }
        };
        const change = () => {
            if (!scheduled) {
                scheduled = setTimeout(send, 40);
                scheduled.unref();
            }
        };
        const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), 15000);
        heartbeat.unref();
        const client = {
            response: res,
            cleanup: () => {
                clearTimeout(scheduled);
                clearInterval(heartbeat);
                run.events.removeListener("change", change);
                run.events.removeListener("activity", change);
                this.clients.delete(client);
            },
        };
        this.clients.add(client);
        res.once("close", client.cleanup);
        run.events.on("change", change);
        run.events.on("activity", change);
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
