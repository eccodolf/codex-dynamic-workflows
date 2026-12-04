import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readCodexQuota } from "../dist/quota-reset.js";

const STUB = String.raw`
import assert from "node:assert/strict";
import fs from "node:fs";
import readline from "node:readline";

const scenario = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
assert.deepEqual(process.argv.slice(3), ["app-server", "--listen", "stdio://"]);
const input = readline.createInterface({ input: process.stdin });
const expected = ["initialize", "initialized", "account/rateLimits/read"];
let step = 0;
const send = (payload) => process.stdout.write(JSON.stringify(payload) + "\n");
input.on("line", (line) => {
  const request = JSON.parse(line);
  assert.equal(request.method, expected[step++]);
  fs.appendFileSync("requests.jsonl", line + "\n");
  if (scenario.mode === "hang") return;
  if (request.method === "initialize") {
    assert.equal(typeof request.params.clientInfo.name, "string");
    assert.equal(typeof request.params.clientInfo.version, "string");
    send({ id: request.id, result: { userAgent: "fixture", platformFamily: "fixture", platformOs: "fixture" } });
  } else if (request.method === "initialized") {
    assert.equal(request.id, undefined);
  } else if (scenario.mode === "rpc-error") {
    send({ id: request.id, error: { code: -32601, message: "fixture unavailable" } });
  } else if (scenario.mode === "malformed") {
    process.stdout.write("not JSON\n");
  } else if (scenario.mode === "oversized") {
    process.stdout.write("x".repeat(1024 * 1024));
  } else if (scenario.mode === "early-exit") {
    input.close();
    process.stdin.destroy();
  } else {
    send({ method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 100, resetsAt: 4_000_000_000 } } } });
    send({ id: request.id + 50, result: { rateLimits: { primary: { usedPercent: 100, resetsAt: 3_000_000_000 } } } });
    const reply = JSON.stringify({ id: request.id, result: scenario.result }) + "\n";
    const split = Math.floor(reply.length / 2);
    process.stdout.write(reply.slice(0, split));
    setImmediate(() => process.stdout.write(reply.slice(split)));
  }
});
`;

function fixture(t) {
  const temp = fs.realpathSync(os.tmpdir());
  const cwd = fs.mkdtempSync(path.join(temp, "wf-quota-adapter-"));
  const entry = path.join(cwd, "app-server-stub.mjs");
  const scenarioFile = path.join(cwd, "scenario.json");
  const log = path.join(cwd, "requests.jsonl");
  fs.writeFileSync(entry, STUB);
  const runtime = {
    command: process.execPath, argsPrefix: [entry, scenarioFile], source: "override", launcher: entry,
    version: "0.173.0", checkedAt: new Date().toISOString(),
  };
  const running = new Set();
  t.after(async () => {
    await Promise.all([...running].map(async (child) => {
      const closed = once(child, "close").catch(() => undefined);
      child.kill();
      await closed;
    }));
    const resolved = fs.realpathSync(cwd);
    assert.equal(path.dirname(resolved), temp);
    assert.match(path.basename(resolved), /^wf-quota-adapter-/);
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  let closed;
  const run = (scenario, observe) => {
    fs.writeFileSync(scenarioFile, JSON.stringify(scenario));
    return readCodexQuota(runtime, cwd, (child) => {
      running.add(child);
      closed = new Promise((resolve) => child.once("close", () => { running.delete(child); resolve(); }));
      observe?.(child);
    });
  };
  return {
    run, runtime, cwd, closed: () => closed,
    reset: async (scenario) => (await run(scenario))?.resetAt,
    requests: () => fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse),
  };
}

const future = () => Math.floor(Date.now() / 1000) + 600;
const bucket = (resetsAt, fields = {}) => ({ primary: { usedPercent: 100, resetsAt }, ...fields });

test("the reused Codex launcher reads only the keyed Codex bucket and latest saturated window", async (t) => {
  const f = fixture(t);
  const reset = future();
  const result = await f.reset({ result: {
    rateLimits: bucket(reset + 300, { limitId: "codex" }),
    rateLimitsByLimitId: {
      other: bucket(reset + 400),
      codex: bucket(reset, { rateLimitReachedType: "rate_limit_reached", secondary: { usedPercent: 102, resetsAt: reset + 100 } }),
    },
  } });
  assert.equal(result, (reset + 100) * 1000);
  await f.closed();
  const requests = f.requests();
  assert.deepEqual(requests.map(({ method }) => method), ["initialize", "initialized", "account/rateLimits/read"]);
  assert.notEqual(requests[0].id, requests[2].id);
});

test("older snapshots fall back only to a Codex or unstamped top-level bucket", async (t) => {
  const f = fixture(t);
  const reset = future();
  for (const limitId of [undefined, null, "codex"]) {
    assert.equal(await f.reset({ result: { rateLimits: bucket(reset, { limitId }) } }), reset * 1000);
    await f.closed();
  }
  assert.equal(await f.run({ result: { rateLimits: bucket(reset, { limitId: "other" }) } }), undefined);
  await f.closed();
});

test("an authoritative Codex bucket cannot be bypassed and spend or unknown limits stay manual", async (t) => {
  const f = fixture(t);
  const reset = future();
  for (const codex of [
    null,
    bucket(reset, { limitId: "other" }),
    bucket(reset, { rateLimitReachedType: "workspace_owner_credits_depleted" }),
    bucket(reset, { rateLimitReachedType: "workspace_member_credits_depleted" }),
    bucket(reset, { rateLimitReachedType: "workspace_owner_usage_limit_reached" }),
    bucket(reset, { rateLimitReachedType: "workspace_member_usage_limit_reached" }),
    bucket(reset, { rateLimitReachedType: "future_reason" }),
    bucket(reset, { spendControlReached: true }),
  ]) {
    const result = {
      rateLimits: bucket(reset, { limitId: "codex" }), rateLimitsByLimitId: { codex },
      accountId: "opaque-account", ordinaryUsageAllowed: true,
    };
    const quota = await f.run({ result });
    assert.equal(quota?.resetAt, undefined);
    assert.notEqual(quota?.usageAllowed, true);
    await f.closed();
  }
});

test("reset timestamps must be valid future Unix seconds for saturated windows", async (t) => {
  const f = fixture(t);
  const reset = future();
  for (const primary of [
    { usedPercent: 99, resetsAt: reset },
    { usedPercent: "100", resetsAt: reset },
    { usedPercent: 100, resetsAt: String(reset) },
    { usedPercent: 100, resetsAt: reset + 0.5 },
    { usedPercent: 100, resetsAt: reset - 1000 },
    { usedPercent: 100, resetsAt: Number.MAX_SAFE_INTEGER },
    { usedPercent: 100, resetsAt: null },
  ]) {
    assert.equal(await f.reset({ result: { rateLimits: { primary } } }), undefined);
    await f.closed();
  }
});

test("a valid reset cannot bypass another saturated window without a future reset", async (t) => {
  const f = fixture(t);
  const reset = future();
  for (const resetsAt of [undefined, reset - 1000, String(reset)]) {
    const rateLimits = bucket(reset, { secondary: { usedPercent: 100, resetsAt } });
    assert.equal(await f.reset({ result: { rateLimits } }), undefined);
    await f.closed();
  }
  const rateLimits = bucket(reset, { secondary: { usedPercent: 50 } });
  assert.equal(await f.reset({ result: { rateLimits } }), reset * 1000);
  await f.closed();
});

test("only explicit ordinary usage permission and hashed opaque account identity are exposed", async (t) => {
  const f = fixture(t);
  const reset = future();
  const rateLimits = bucket(reset, { limitId: "codex", primary: { usedPercent: 12, resetsAt: reset } });
  const accountId = "opaque account with spaces";
  const accountHash = createHash("sha256").update(accountId).digest("hex");
  const result = await f.run({ result: { rateLimits, accountId, ordinaryUsageAllowed: true } });
  assert.equal(result?.accountHash, accountHash);
  assert.equal(result?.usageAllowed, true);
  assert.equal(result?.resetAt, undefined);
  assert.doesNotMatch(JSON.stringify(result), /opaque account with spaces/);
  await f.closed();

  for (const [value, expected] of [[false, false], [null, undefined], [undefined, undefined], ["true", undefined]]) {
    const result = await f.run({ result: { rateLimits, accountId: " ", ordinaryUsageAllowed: value } });
    assert.equal(result?.usageAllowed, expected);
    assert.equal(result?.accountHash, undefined);
    await f.closed();
  }
  const foreign = { rateLimits: bucket(reset, { limitId: "different" }), accountId, ordinaryUsageAllowed: true };
  assert.equal(await f.run({ result: foreign }), undefined);
  await f.closed();
});

test("unavailable, malformed, oversized and truncated protocol responses fail closed", async (t) => {
  const f = fixture(t);
  for (const mode of ["rpc-error", "malformed", "oversized", "early-exit"]) {
    assert.equal(await f.run({ mode }), undefined, mode);
    await f.closed();
  }
  const missing = { ...f.runtime, command: path.join(f.cwd, "not-a-real-executable") };
  assert.equal(await readCodexQuota(missing, f.cwd), undefined);
});

test("a hanging app server times out and child cancellation resolves without a reset", async (t) => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let spawned;
    const pending = f.run({ mode: "hang" }, (child) => { spawned = once(child, "spawn"); });
    await spawned;
    t.mock.timers.tick(5000);
    const waiting = Symbol("still waiting after five seconds");
    assert.equal(await Promise.race([pending, Promise.resolve(waiting)]), undefined);
    await f.closed();
  } finally {
    t.mock.timers.reset();
  }

  assert.equal(await f.run({ mode: "hang" }, (child) => child.once("spawn", () => child.kill())), undefined);
  await f.closed();
  assert.equal(await f.run({ mode: "hang" }, () => { throw new Error("fixture cancelled"); }), undefined);
  await f.closed();
});
