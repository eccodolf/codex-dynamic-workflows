import { test } from "node:test";
import assert from "node:assert/strict";
import { compileWorkflow, formatDiagnostics } from "../dist/compiler.js";
import { workflowFixture } from "./helpers.mjs";

const compile = (source) => compileWorkflow("wf.ts", source, "run");

test("the estimate counts subagent aliases and ignores unrelated ask methods", () => {
  const compiled = compile(`
    const { ask: send } = agent();
    const other = { ask() {} };
    for (let i=0;i<5;i++) { other.ask(); await send("a"); }
  `);
  assert.equal(compiled.ok, true, formatDiagnostics(compiled.diagnostics));
  assert.equal(compiled.askSites, 1);
  assert.deepEqual(compiled.askRange, { min: 5, max: 5 });
  assert.deepEqual(compile('while(args.more) await agent()["ask"]("a");').askRange, { min: 0, max: null });
});

test("the minimum excludes asks skipped by short-circuit assignments or optional calls", () => {
  for (const expression of ['result ||= await agent().ask("a")', 'result &&= await agent().ask("a")',
    'result ??= await agent().ask("a")', 'await maybe?.ask("a")', 'await maybe?.ask?.("a")']) {
    const compiled = compile(`let result = "existing"; const maybe = args.run ? agent() : undefined;
      for (let i=0;i<5;i++) ${expression};`);
    assert.equal(compiled.ok, true, formatDiagnostics(compiled.diagnostics));
    assert.deepEqual(compiled.askRange, { min: 0, max: 5 }, expression);
  }
});

test("escaped ask references keep direct calls in the minimum and leave the maximum unknown", () => {
  for (const callback of ['a["ask"]', 'send']) {
    const compiled = compile(`
      const a = agent(), {ask: send} = a;
      await a.ask("first");
      if (args.more) await Promise.resolve("x").then(${callback});
    `);
    assert.equal(compiled.ok, true, formatDiagnostics(compiled.diagnostics));
    assert.deepEqual(compiled.askRange, { min: 1, max: null });
    assert.equal(compiled.askSites, 2);
  }
  assert.deepEqual(compile('const send = agent().ask; for (let i=0;i<2;i++) await send("x");').askRange, { min: 2, max: 2 });
});

test("typed destructuring distinguishes agent calls from unrelated methods", () => {
  for (const [source, expected] of [["agent()", 1], ["{ ask: async (p: string) => p }", 0]]) {
    const compiled = compile(`for (let i=0; i<3; i++) {
      const { ask: send }: { ask: (prompt: string) => Promise<string> } = ${source};
      await send("go");
    }`);
    assert.equal(compiled.ok, true, formatDiagnostics(compiled.diagnostics));
    assert.equal(compiled.askSites, expected);
    assert.deepEqual(compiled.askRange, { min: 0, max: expected ? null : 0 });
  }
});

test("ask ranges count bounded iterations, alternatives and optional exits", () => {
  const ask = 'await agent().ask("inspect");';
  for (const [source, min, max] of [
    [`for(let i=0;i<2;i++) for(let j=2;j>0;--j) ${ask}`, 4, 4],
    [`for(let i=-1;i<=5;i+=2) ${ask}`, 4, 4],
    [`for(let i=5;i>=0;i-=2) ${ask}`, 3, 3],
    [`for(let i=3;i<3;i++) ${ask}`, 0, 0],
    [`const results:string[]=[]; for(let i=0;i<5;i++) results[i]=${ask}`, 5, 5],
    [`for(const x of [1,2]) ${ask}`, 2, 2],
    [`for(let i=0;i<5;i++){ ${ask} if(args.done) break; }`, 1, 5],
    [`for(let i=0;i<5;i++){ if(args.skip) continue; ${ask} }`, 0, 5],
    [`for(let i=0;i<5;i++){ if(args.done) break; ${ask} }`, 0, 5],
    [`if(args.done){ ${ask} }else{ ${ask} ${ask} }`, 1, 2],
    [`return args.fast ? agent().ask("one") : Promise.all([agent().ask("a"), agent().ask("b")]);`, 1, 2],
    [`await Promise.all([agent().ask(await agent().ask("seed")), agent().ask("b")]);`, 3, 3],
    [`do { ${ask} } while(await agent().ask<boolean>("next?"));`, 2, null],
    [`while(await agent().ask<boolean>("next?")) { ${ask} }`, 1, null],
    [`for(let i=0;i<Number(args.n);i++) ${ask}`, 0, null],
    [`for(let i=0;i<5;i++){ if(args.retry) i--; ${ask} }`, 0, null],
    [`for(let i=0;i<5;i++){ [i]=[-1]; ${ask} }`, 0, null],
    [`for(let i=0;i<5;i++){ const retry = () => { i = 0; }; retry(); ${ask} }`, 0, null],
    [`for(let i=0;i<5;i-=1) ${ask}`, 0, null],
    [`for(let i=0;i<5;i*=2) ${ask}`, 0, null],
    [`for(let i=0;i<=9007199254740991;i++) ${ask}`, 0, null],
    [`for(let i=0;i<100000000;i++) for(let j=0;j<100000000;j++) ${ask}`, Number.MAX_SAFE_INTEGER, null],
    [`for(const item of await files.glob("*")) ${ask}`, 0, null],
  ]) {
    const compiled = compile(source);
    assert.equal(compiled.ok, true, formatDiagnostics(compiled.diagnostics));
    assert.deepEqual(compiled.askRange, { min, max }, source);
  }
});

const GOOD = `
interface Inner { /** x */ x: number }
interface Finding { /** path */ path: string; inner: Inner }
phase("Review each file");
const paths = await files.glob("src/**/*.ts");
const reviews = await Promise.all(
  paths.map((p) => agent(\`reviewer-\${p}\`).ask<Finding>(\`Review \${p}\`)),
);
phase("Check the gate");
const check = await world.run("npm", ["test"]);
log("done", check.exitCode);
return { count: reviews.length };
`;

test("a valid script compiles and the analysis is collected", () => {
  const r = compile(GOOD);
  assert.equal(r.ok, true, formatDiagnostics(r.diagnostics));
  assert.deepEqual(r.phases, ["Review each file", "Check the gate"]);
  assert.deepEqual(r.commands, ["npm"]);
  assert.deepEqual(r.agentNames, []);
  assert.equal(r.askSites, 1);
  assert.deepEqual(r.askRange, { min: 0, max: null });
  assert.equal(r.holes.length, 0);
  assert.ok(r.typeText.Finding.includes("path: string"));
  // transitive type reference is rendered alongside
  assert.ok(r.typeText.Finding.includes("interface Inner"));
});

test("linear workflows are rejected while branches, loops, and parallel work compile", () => {
  const linear = `
phase("Prepare");
const first = await agent("prepare").ask("prepare");
phase("Review");
return await agent("review").ask(first);
`;
  const result = compile(linear);
  assert.equal(result.ok, false);
  assert.match(formatDiagnostics(result.diagnostics), /linear workflow/i);
  assert.equal(compile(`return await Promise.all([agent("one").ask("one")]);`).ok, false);

  for (const script of [
    `if (args.runReview) return await agent("review").ask("check"); return "skipped";`,
    `return args.choice ? await agent("one").ask("one") : await agent("two").ask("two");`,
    `for (const item of ["one", "two"]) await agent(item).ask(item);`,
    `return await Promise.all([agent("one").ask("one"), agent("two").ask("two")]);`,
  ]) {
    const accepted = compile(script);
    assert.equal(accepted.ok, true, formatDiagnostics(accepted.diagnostics));
  }
  assert.equal(compileWorkflow("snippet.ts", "return 1;", "snippet").ok, true);
});

test("duplicate literal agent names are a compile error", () => {
  const r = compile(`const a = agent("judge"); const b = agent("judge"); await a.ask("hi");`);
  assert.equal(r.ok, false);
  assert.ok(r.diagnostics.some((d) => d.message.includes("duplicate subagent name")));
  assert.deepEqual(r.agentNames, ["judge"]);
});

test("world.run with a non-literal command is rejected", () => {
  const r = compile(`const cmd = "npm"; await world.run(cmd, ["test"]);`);
  assert.equal(r.ok, false);
  assert.ok(r.diagnostics.some((d) => d.message.includes("command must be a compile-time string literal")));
});

test("phase() with a non-literal name is rejected", () => {
  const r = compile(`const n = "x"; phase(n); await world.run("ls", []);`);
  assert.equal(r.ok, false);
  assert.ok(r.diagnostics.some((d) => d.message.includes("compile-time string literal")));
});

test("a hole name colliding with a phase name is rejected", () => {
  const r = compile(`phase("step"); return await hole("step", "…");`);
  assert.equal(r.ok, false);
  assert.ok(r.diagnostics.some((d) => d.message.includes("used twice")));
});

test("import statements are rejected", () => {
  const r = compile(`import fs from "fs";\nawait world.run("ls", []);`);
  assert.equal(r.ok, false);
  assert.ok(r.diagnostics.some((d) => d.message.includes("cannot import or export")));
});

test("Date and Math.random are rejected for replayability", () => {
  const d = compile(`const t = Date.now(); await world.run("ls", []);`);
  assert.ok(d.diagnostics.some((x) => x.message.includes("`Date` is not available")));
  const m = compile(`const r = Math.random(); await world.run("ls", []);`);
  assert.ok(m.diagnostics.some((x) => x.message.includes("Math.random")));
});

test("inline object types in ask<T> must be extracted to declarations", () => {
  const r = compile(`const v = await agent().ask<{ a: string }>("judge");`);
  assert.equal(r.ok, false);
  assert.ok(r.diagnostics.some((d) => d.message.includes("named interface, type alias, or primitive")));
});

test("primitive type arguments to ask<T> are allowed", () => {
  const r = compile(workflowFixture(`const v = await agent("p1").ask<string>("summarize");\nreturn v;`));
  assert.equal(r.ok, true, formatDiagnostics(r.diagnostics));
});

test("ask<T> with an undeclared type is rejected", () => {
  const r = compile(`const v = await agent().ask<Missing>("judge");`);
  assert.ok(r.diagnostics.some((d) => d.message.includes('type "Missing" is not declared')));
});

test("type errors surface with file positions", () => {
  const r = compile(`console.log("no console here");\nawait world.run("ls", []);`);
  assert.equal(r.ok, false);
  const d = r.diagnostics.find((x) => x.message.includes("console"));
  assert.ok(d);
  assert.equal(d.file, "wf.ts");
  assert.equal(d.line, 1);
  assert.ok(d.col >= 1);
});

test("snippet mode forbids the run-only facade", () => {
  const r = compileWorkflow("snippet.ts", `await agent("a").ask("hi");`, "snippet");
  assert.equal(r.ok, false);
  assert.ok(r.diagnostics.some((d) => d.message.includes("not available in a snippet")));
});

test("a wrong argument shape is a type error", () => {
  const r = compile(`phase(123);`);
  assert.equal(r.ok, false);
});

test("formatDiagnostics renders path:line:col", () => {
  const r = compile(`phase(123);`);
  const text = formatDiagnostics(r.diagnostics);
  assert.match(text, /wf\.ts:\d+:\d+ error:/);
});

test("unfilled and filled holes are located in the source", () => {
  const r = compile(workflowFixture(`phase("one");\nawait world.run("ls", []);\nreturn await hole("decide", "…");`));
  assert.equal(r.ok, true, formatDiagnostics(r.diagnostics));
  assert.equal(r.holes[0].name, "decide");
  assert.equal(r.holes[0].line, 3);
});

test("model routing tables collect their ids; the key must exist in the table", () => {
  const r = compile(workflowFixture(`
const ROUTES = { judge: "m-judge", scout: "m-scout" } as const;
interface Kind { kind: "judge" | "scout" }
const k: Kind["kind"] = "judge";
await agent("a").ask("unused");
const pick = model(k, ROUTES);
void pick;
`));
  assert.equal(r.ok, true, formatDiagnostics(r.diagnostics));
  assert.deepEqual(r.models, ["m-judge", "m-scout"]);
  assert.equal(r.usesDefaultModel, true);
  // a key outside the table is a type error — the router's type decides what exists
  const bad = compile(`
const ROUTES = { judge: "m-judge" } as const;
const pick = model("nope", ROUTES);
void pick;
`);
  assert.equal(bad.ok, false);
});

test("model table values and agent models must be literals", () => {
  const computed = compile(`
const id = "m-" + "x";
const ROUTES = { judge: id } as const;
await agent("a", { model: model("judge", ROUTES) }).ask("hi");
`);
  assert.ok(computed.diagnostics.some((d) => d.message.includes("model table value is a string literal")));
  const computedAgent = compile(`
const m = "m-x";
await agent("a", { model: m }).ask("hi");
`);
  assert.ok(computedAgent.diagnostics.some((d) => d.message.includes("the agent model is a string literal")));
  const ok = compile(workflowFixture(`await agent("a", { model: "m-lit" }).ask("hi");`));
  assert.equal(ok.ok, true, formatDiagnostics(ok.diagnostics));
  assert.deepEqual(ok.models, ["m-lit"]);
  assert.equal(ok.usesDefaultModel, false);
});
