import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";

export async function rpcClient(entry, { cwd, env, roots, args = [] } = {}) {
  const child = spawn(process.execPath, [entry, ...args], { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let buffer = "", sequence = 0, stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.method === "roots/list" && message.id !== undefined) {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { roots: roots ?? [] } }) + "\n");
      } else if (pending.has(message.id)) {
        const item = pending.get(message.id); pending.delete(message.id); clearTimeout(item.timer); item.resolve(message);
      }
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const rejectAll = (error) => { for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); } pending.clear(); };
  child.on("error", rejectAll);
  child.on("exit", () => rejectAll(new Error("MCP server exited: " + stderr.slice(-1000))));
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("MCP timeout: " + method + ": " + stderr.slice(-1000))); }, 15000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const initialized = await send("initialize", { protocolVersion: "2024-11-05", capabilities: roots === undefined ? {} : { roots: {} }, clientInfo: { name: "isolated-test", version: "1" } });
  assert.ok(initialized.result, JSON.stringify(initialized));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  return {
    send,
    async call(name, args = {}) {
      const response = await send("tools/call", { name, arguments: args });
      assert.ok(response.result, JSON.stringify(response));
      return response.result;
    },
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit"); child.kill(); await exited;
    },
  };
}

export function rpcBody(response) {
  assert.equal(response.isError, false, response.content?.[0]?.text);
  return JSON.parse(response.content[0].text);
}
