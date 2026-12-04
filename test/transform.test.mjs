import { test } from "node:test";
import assert from "node:assert/strict";
import { spliceHoleFills, buildExecSource } from "../dist/transform.js";

test("spliceHoleFills replaces an unfilled hole with an async IIFE body", () => {
  const src = `const x = 1;\nreturn await hole<string>("step one", \`x is \${x}\`);\n`;
  const { source, spliced } = spliceHoleFills(src, { "step one": `return "filled:" + x;` });
  assert.deepEqual(spliced, ["step one"]);
  assert.match(source, /\(async \(\) => \{/);
  assert.match(source, /return "filled:" \+ x;/);
  assert.ok(!source.includes('hole<string>'));
});

test("spliceHoleFills leaves holes with a body untouched", () => {
  const src = `return await hole<string>("h", "p", async () => "already filled");`;
  const { source, spliced } = spliceHoleFills(src, { h: `return "new";` });
  assert.deepEqual(spliced, []);
  assert.equal(source, src);
});

test("spliceHoleFills only touches the named hole", () => {
  const src = `const a = await hole<number>("first", "…");\nconst b = await hole<number>("second", "…");\nreturn a + b;\n`;
  const { source, spliced } = spliceHoleFills(src, { second: `return 2;` });
  assert.deepEqual(spliced, ["second"]);
  assert.ok(source.includes('hole<number>("first"'));
  assert.ok(!source.includes('hole<number>("second"'));
});

test("buildExecSource rewrites typed asks and erases types", async () => {
  const src = `
interface Verdict { approved: boolean }
const judge = agent("judge");
const v = await judge.ask<Verdict>("Judge this.");
const plain = await judge.ask("And now plain.");
return v.approved ? plain : "none";
`;
  const js = buildExecSource(src);
  assert.ok(!js.includes("interface"), "interfaces are erased");
  // Type and lexical phase are runtime metadata; untyped asks keep an undefined type.
  assert.match(js, /ask\("Judge this\.", "Verdict", ""\)/);
  assert.match(js, /ask\("And now plain\.", void 0, ""\)/);
  // the wrapped script is runnable: agent/log are looked up as globals
  const calls = [];
  const sandbox = {
    agent: (name) => ({ ask: async (prompt, t) => { calls.push([name, prompt, t]); return t === undefined ? "plain reply" : { approved: true }; } }),
  };
  const vm = await import("node:vm");
  const context = vm.createContext(sandbox);
  const result = await new vm.Script(js, { filename: "wf.js" }).runInContext(context);
  assert.deepEqual(calls, [["judge", "Judge this.", "Verdict"], ["judge", "And now plain.", undefined]]);
  assert.equal(result, "plain reply");
});

test("buildExecSource keeps top-level await and return semantics", async () => {
  const vm = await import("node:vm");
  const js = buildExecSource(`const a = await Promise.resolve(2);\nreturn a * 21;`);
  const result = await new vm.Script(js).runInContext(vm.createContext({}));
  assert.equal(result, 42);
});
