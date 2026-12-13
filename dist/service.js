import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { acquireWorkflowOwner, WorkflowOwnershipError } from "./engine.js";
import { codexHome } from "./storage.js";
import { sha256, writeFileAtomic } from "./util.js";
function directory(id) {
    if (!/^[a-f0-9]{64}$/.test(id))
        throw new Error("Invalid workflow service id.");
    return path.join(codexHome(), "dynamic-workflows", "services", id);
}
function address(key) {
    const name = "codex-wf-" + sha256(key).slice(0, 40);
    return process.platform === "win32" ? "\\\\.\\pipe\\" + name : "/tmp/" + name + ".sock";
}
// Named pipes can be enumerated. Authenticate both peers before forwarding any MCP bytes.
function expectProof(socket, proof) {
    const bytes = Buffer.from(proof);
    return new Promise((resolve, reject) => {
        let offset = 0;
        const closed = () => reject(new Error("Workflow service closed during handshake."));
        socket.once("close", closed);
        socket.setTimeout(5000, () => socket.destroy());
        const read = (chunk) => {
            if (chunk.length > bytes.length - offset || !timingSafeEqual(chunk, bytes.subarray(offset, offset + chunk.length))) {
                socket.destroy();
                return;
            }
            offset += chunk.length;
            if (offset === bytes.length) {
                socket.pause();
                socket.setTimeout(0);
                socket.off("data", read);
                socket.off("close", closed);
                resolve();
            }
        };
        socket.on("data", read);
        socket.resume();
    });
}
export async function connectService(entry, version, parent) {
    const settings = Object.entries(process.env).filter(([k]) => k.startsWith("CODEX_WF_") || k === "CODEX_BIN").sort();
    const id = sha256(JSON.stringify([entry, version, process.cwd(), settings, parent]));
    const file = path.join(directory(id), "key");
    const until = Date.now() + 12000;
    let nextLaunch = 0;
    let failure;
    while (Date.now() < until) {
        if (failure)
            throw failure;
        try {
            const key = fs.readFileSync(file, "utf8");
            const socket = net.createConnection(address(key));
            socket.on("error", () => socket.destroy());
            await expectProof(socket, sha256("server" + key));
            socket.write(sha256("client" + key));
            await expectProof(socket, "ready");
            socket.once("close", () => process.stdin.destroy());
            process.stdin.pipe(socket).pipe(process.stdout);
            return;
        }
        catch (error) {
            if (error.code && error.code !== "ENOENT")
                throw error;
        }
        if (Date.now() >= nextLaunch) {
            const worker = spawn(process.execPath, [entry, "--worker", id, parent], {
                detached: true, windowsHide: true, stdio: "ignore",
            });
            worker.on("error", error => { failure = error; });
            worker.unref();
            nextLaunch = Date.now() + 2500;
        }
        await sleep(80);
    }
    throw new Error("Could not connect to the local workflow service.");
}
export function startService(id, engine, attach) {
    const dir = directory(id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let release;
    try {
        release = acquireWorkflowOwner(dir, "Workflow service");
    }
    catch (error) {
        if (error instanceof WorkflowOwnershipError)
            return false;
        throw error;
    }
    const key = randomBytes(32).toString("hex");
    const file = path.join(dir, "key");
    let clients = 0;
    let idleSince = Date.now();
    const listener = net.createServer(socket => {
        clients++;
        socket.on("error", () => socket.destroy());
        socket.once("close", () => { clients--; idleSince = Date.now(); });
        socket.write(sha256("server" + key));
        void expectProof(socket, sha256("client" + key)).then(async () => {
            await attach(socket);
            socket.write("ready");
            socket.resume();
        }).catch(() => socket.destroy());
    });
    const timer = setInterval(() => {
        if (clients || [...engine.runs.values()].some(run => run.isLive() ||
            (!run.meta.pauseState && run.meta.quotaResumeAt !== undefined && run.meta.status === "stopped" && run.meta.stopReason === "model_quota"))) {
            idleSince = Date.now();
        }
        else if (Date.now() - idleSince >= 3000) {
            clearInterval(timer);
            fs.rmSync(file, { force: true });
            listener.close();
            release();
        }
    }, 500);
    listener.once("error", () => { clearInterval(timer); release(); });
    listener.listen(address(key), () => writeFileAtomic(file, key));
    return true;
}
