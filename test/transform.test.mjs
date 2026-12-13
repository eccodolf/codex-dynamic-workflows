import { test } from "node:test";
import assert from "node:assert/strict";
import * as vm from "node:vm";
import { spliceHoleFills, buildExecSource } from "../dist/transform.js";
import { compileWorkflow } from "../dist/compiler.js";
import { realmContext } from "../dist/engine.js";
import { workflowFixture } from "./helpers.mjs";

const execute = (source, bridge = {}) => new vm.Script(buildExecSource(source)).runInContext(realmContext(bridge));

test("a fill retains its hole station, lexical bindings and return type contract", async () => {
  const src = `const x = 1; return await hole<string>("step one", \`x is \${x}\`);`;
  const { source, spliced } = spliceHoleFills(src, { "step one": 'return "filled:" + x;' });
  assert.deepEqual(spliced, ["step one"]);
  const compiled = compileWorkflow("fill.ts", workflowFixture(source), "run");
  assert.equal(compiled.ok, true);
  assert.equal(compiled.phaseGraph.nodes[0].id, "step one");
  assert.equal(await execute(source), "filled:1");
  const wrong = spliceHoleFills(src, { "step one": "return 123;" });
  assert.equal(compileWorkflow("bad-fill.ts", workflowFixture(wrong.source), "run").ok, false);
});

test("spliceHoleFills leaves holes with a body untouched", () => {
  const src = 'return await hole<string>("h", "p", async () => "already filled");';
  const { source, spliced } = spliceHoleFills(src, { h: 'return "new";' });
  assert.deepEqual(spliced, []);
  assert.equal(source, src);
});

test("fills only replace the named unfilled site and compose without losing scope", async () => {
  const src = 'const a = await hole<number>("first", "…"); const b = await hole<number>("second", "…"); return a + b;';
  const second = spliceHoleFills(src, { second: "return 2;" });
  assert.deepEqual(second.spliced, ["second"]);
  assert.deepEqual(spliceHoleFills(second.source, { second: "return 99;" }).spliced, []);
  const first = spliceHoleFills(second.source, { first: "return 1;" });
  assert.equal(await execute(first.source), 3);
});

test("a trailing comma and comment remain valid when the hole gets a body", async () => {
  const fill = spliceHoleFills('return await hole<string>("h", "prompt", /* trailing */);', { h: 'return "ok";' });
  assert.equal(compileWorkflow("trailing.ts", workflowFixture(fill.source), "run").ok, true);
  assert.equal(await execute(fill.source), "ok");
});

test("typed asks pass their contract only to actual agent handles", async () => {
  const src = `interface Verdict { approved: boolean }
const judge = agent("judge");
const v = await judge.ask<Verdict>("Judge this.");
const plain = await judge.ask("And now plain.");
return v.approved ? plain : "none";`;
  const calls = [];
  const result = await execute(src, {
    agent: (name) => ({ ask: async (prompt, t) => {
      calls.push([name, prompt, t]);
      return t === undefined ? "plain reply" : { approved: true };
    } }),
  });
  assert.deepEqual(calls, [["judge", "Judge this.", "Verdict"], ["judge", "And now plain.", undefined]]);
  assert.equal(result, "plain reply");
});

test("optional agent calls keep their type contract and ordinary optional methods still short circuit", async () => {
  const result = await execute(`interface V { approved: boolean } const a=agent("a"); return (await a?.ask<V>("typed optional")).approved;`, {
    agent: () => ({ ask: async (_prompt, type) => type === "V" ? { approved: true } : "raw" }),
  });
  assert.equal(result, true);
  const ordinary = await execute(`let calls=0; const absent=undefined; const local={ask:(...args:string[])=>args.length}; const x=absent?.ask((calls++,"x")); const y=local.ask?.("y"); return {calls,y,x:typeof x};`);
  assert.deepEqual(JSON.parse(JSON.stringify(ordinary)), { calls: 0, y: 1, x: "undefined" });
});

test("buildExecSource keeps top-level await and return semantics", async () => {
  assert.equal(await execute("const a = await Promise.resolve(2); return a * 21;"), 42);
});

test("computational loops only use the existing guard, including nested branches", async () => {
  const events = [];
  const result = await execute(`
    phase("Work");
    let sum = 0;
    for (let i = 0; i < 1000; i++) if (i % 2) sum++;
    return sum;`, { phase: () => "one", trace: (...args) => events.push(args) });
  assert.equal(result, 500);
  assert.deepEqual(events, []);
});

test("a deferred future captures the original visit before a sibling reuses its name", async () => {
  const parents = [], reports = [];
  await execute(`
    phase("Test");
    const worker = future(async () => { report("first"); phase("Child"); });
    phase("Test");
    report("second");
    await worker;`, {
    phase: (_name, _path, parent) => "v" + parents.push(parent),
    report: (item, _tag, _site, _phase, visitId) => reports.push([item, visitId]),
  });
  assert.deepEqual(reports, [["second", "v2"], ["first", "v1"]]);
  assert.deepEqual(parents, [undefined, undefined, "v1"]);
});

test("a markerless async function captures the visit at invocation", async () => {
  const reports = [];
  let visits = 0;
  await execute(`
    phase("T");
    const p = (async () => { await Promise.resolve(); report(1); })();
    phase("T");
    await Promise.all([p, Promise.resolve(report(2))]);`, {
    phase: () => "v" + ++visits,
    report: (item, _tag, _site, _phase, visitId) => reports.push([item, visitId]),
  });
  assert.deepEqual(reports, [[2, "v2"], [1, "v1"]]);
});

test("deferred promise callbacks retain the lexical visit before the next same-name phase", async () => {
  const reports = [];
  let visits = 0;
  await execute(`
    phase("T");
    const p = Promise.resolve().then(() => report(1));
    phase("T");
    await Promise.all([p, Promise.resolve(report(2))]);`, {
    phase: () => "v" + ++visits,
    report: (item, _tag, _site, _phase, visitId) => reports.push([item, visitId]),
  });
  assert.deepEqual(reports, [[2, "v2"], [1, "v1"]]);
});

test("a shared helper keeps each same-name caller's visit across an await", async () => {
  const reports = [];
  let visits = 0;
  await execute(`
    async function send(i: number) { await Promise.resolve(); report(i); }
    phase("T");
    const p = send(1);
    phase("T");
    await Promise.all([p, send(2)]);`, {
    phase: () => "v" + ++visits,
    report: (item, _tag, _site, phase, visitId) => reports.push([item, phase, visitId]),
  });
  assert.deepEqual(reports, [[1, "T", "v1"], [2, "T", "v2"]]);
});

for (const [context, calls] of [
  ["nested", 'const p = send(1); const q = (async () => { phase("T"); await send(2); })();'],
  ["deferred", 'const p = Promise.resolve().then(() => send(1)); phase("T"); const q = send(2);'],
]) {
  test(`a shared helper keeps its phase without guessing visits for ${context} calls`, async () => {
    const reports = [];
    let visits = 0;
    await execute(`
      async function send(i: number) { await Promise.resolve(); report(i); }
      phase("T");
      ${calls}
      await Promise.all([p, q]);`, {
      phase: () => "v" + ++visits,
      report: (item, _tag, _site, phase, visitId) => reports.push([item, phase, visitId]),
    });
    assert.deepEqual(reports.sort(), [[1, "T", undefined], [2, "T", undefined]]);
  });
}

test("adding a visit cursor preserves strict function receivers", async () => {
  const value = await execute('function check() { "use strict"; phase("Check"); return this === undefined; } return check();');
  assert.equal(value, true);
});
