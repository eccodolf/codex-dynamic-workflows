import { test } from "node:test";
import assert from "node:assert/strict";
import { Dashboards, renderChart } from "../dist/dashboards.js";

const stream = { x: { field: "round" }, y: { field: "ms" } };

test("the chart keeps a bounded window, deduplicates ids, and does not expose mutable state", () => {
  const charts = new Dashboards();
  assert.equal(charts.define("perf", { ...stream, maxPoints: 2 }), true);
  assert.equal(charts.define("perf", { ...stream, maxPoints: 2 }), false);
  for (let i = 1; i <= 3; i++) charts.report(`event-${i}`, { round: i, ms: i * 10 }, "perf");
  charts.report("event-3", { round: 99, ms: 999 }, "perf");
  const view = charts.snapshots()[0];
  assert.deepEqual(view.points, [{ label: "2", value: 20 }, { label: "3", value: 30 }]);
  view.points[0].value = -1;
  assert.equal(charts.snapshots()[0].points[0].value, 20);
});

test("nested own fields are projected, inherited and non-finite data are counted as invalid", () => {
  const charts = new Dashboards();
  charts.define("nested", { x: { field: "point.x", label: "Round" }, y: { field: "point.y", label: "ms" }, type: "bar" });
  charts.report("1", { point: { x: "first", y: -3 } }, "nested");
  charts.report("2", { point: { x: "bad", y: Infinity } }, "nested");
  charts.report("3", Object.create({ point: { x: "inherited", y: 10 } }), "nested");
  charts.report("4", null, "nested");
  charts.report("5", { point: { x: NaN, y: 1 } }, "nested");
  const view = charts.snapshots()[0];
  assert.deepEqual(view.points, [{ label: "first", value: -3 }]);
  assert.equal(view.invalidItems, 4);
  assert.equal(view.type, "bar");
  assert.match(renderChart(view), /\| Round \| ms \|/);
});

test("an earlier report is retained until its chart is declared", () => {
  const charts = new Dashboards();
  assert.deepEqual(charts.report("0", { round: 0, ms: 1 }), []);
  assert.deepEqual(charts.report("1", { round: 1, ms: 8 }, "later"), []);
  charts.define("later", stream);
  assert.deepEqual(charts.snapshots()[0].points, [{ label: "1", value: 8 }]);
});

test("static points and titles are copied and markdown cells are escaped", () => {
  const charts = new Dashboards();
  const spec = { title: "zero|baseline", points: [{ label: "a|b\nnext", value: 0 }] };
  charts.define("static", spec, { title: "Chosen title" });
  spec.points[0].value = 999;
  const view = charts.snapshots()[0];
  assert.equal(view.points[0].value, 0);
  assert.equal(view.title, "Chosen title");
  assert.match(renderChart(view), /a\\\|b next/);
  charts.report("1", { round: 1, ms: 8 }, "static");
  assert.equal(charts.snapshots()[0].points.length, 1);
});

test("invalid definitions reject before a chart can be published", () => {
  const charts = new Dashboards();
  assert.throws(() => charts.define("../escape", stream), /file-safe/);
  assert.throws(() => charts.define("none", null), /needs static points/);
  for (const spec of [
    { points: "wrong" }, { points: [null] }, { points: [{ label: "bad", value: NaN }] },
    { x: { field: "constructor.x" }, y: { field: "ms" } },
    { x: { field: "" }, y: { field: "ms" } },
    { ...stream, maxPoints: 0 }, { ...stream, maxPoints: 10001 },
    { ...stream, maxPoints: 1.5 }, { ...stream, type: "unknown" },
  ]) assert.throws(() => charts.define("invalid", spec));
  assert.deepEqual(charts.snapshots(), []);
});
