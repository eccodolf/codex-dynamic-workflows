import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { compileWorkflow, formatDiagnostics } from "../dist/compiler.js";

test("the documented Git review example compiles and makes its command visible", () => {
  const script = fs.readFileSync(new URL("../examples/review-changes.ts", import.meta.url), "utf8");
  const result = compileWorkflow("review-changes.ts", script, "run");
  assert.equal(result.ok, true, formatDiagnostics(result.diagnostics));
  assert.deepEqual(result.commands, ["npm"]);
  assert.deepEqual(result.phases, ["Collect changes", "Review", "Verify"]);
});

test("the minimum package Node version matches the oldest CI runner", () => {
  const read = (file) => fs.readFileSync(new URL("../" + file, import.meta.url), "utf8");
  const packageNode = JSON.parse(read("package.json")).engines.node;
  const lockNode = JSON.parse(read("package-lock.json")).packages[""].engines.node;
  const matrix = read(".github/workflows/ci.yml").match(/node: \[(\d+),/);
  assert.ok(matrix);
  assert.equal(packageNode, ">=" + matrix[1]);
  assert.equal(lockNode, packageNode);
});
