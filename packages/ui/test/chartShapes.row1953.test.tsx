// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/chartShapes.row1953.test.tsx
// Row 1953: radar, radial, stacked bar and horizontal bar in the validated chart subset, with
// accessible data tables and theme colors; everything else keeps the existing refusal.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { parseChartSpec } from "../src/visualization/chartSpec.js";
import { chartDataTable } from "../src/visualization/chartTable.js";
import { ChartBlock } from "../src/visualization/ChartBlock.js";
import { DARK_CHART_PALETTE, LIGHT_CHART_PALETTE, renderChartSvg } from "../src/visualization/renderChartSvg.js";

const SKILLS = [
  { skill: "Speed", who: "A", score: 8 },
  { skill: "Power", who: "A", score: 5 },
  { skill: "Range", who: "A", score: 7 },
  { skill: "Speed", who: "B", score: 4 },
  { skill: "Power", who: "B", score: 9 },
  { skill: "Range", who: "B", score: 6 },
];
const radar = {
  title: "Skills",
  data: { values: SKILLS },
  mark: "radar",
  encoding: { x: { field: "skill", type: "nominal" }, y: { field: "score", type: "quantitative" }, color: { field: "who" } },
};
const radial = {
  title: "Progress",
  max: 50,
  data: { values: [{ done: 30 }] },
  mark: "radial",
  encoding: { theta: { field: "done", type: "quantitative" } },
};
const stacked = {
  title: "Sales",
  data: { values: [{ q: "Q1", r: "N", v: 10 }, { q: "Q1", r: "S", v: 5 }, { q: "Q2", r: "N", v: 7 }] },
  mark: "bar",
  encoding: { x: { field: "q", type: "nominal" }, y: { field: "v", type: "quantitative", stack: true }, color: { field: "r" } },
};
const horizontal = {
  title: "Pets",
  data: { values: [{ pet: "Cat", n: 3 }, { pet: "Dog", n: 5 }] },
  mark: "bar",
  encoding: { y: { field: "pet", type: "nominal" }, x: { field: "n", type: "quantitative" } },
};

const parse = (spec: unknown) => parseChartSpec(JSON.stringify(spec));
const ok = (spec: unknown) => {
  const parsed = parse(spec);
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
  return parsed.spec;
};
const refusal = (spec: unknown) => {
  const parsed = parse(spec);
  assert.equal(parsed.ok, false);
  return (parsed as { error: string }).error;
};

test("the four shapes validate", () => {
  for (const spec of [radar, radial, stacked, horizontal]) ok(spec);
  assert.equal(ok(radial).max, 50);
  assert.equal(ok(stacked).stack, true);
});

test("other marks, modes and misuse keep being refused", () => {
  assert.match(refusal({ ...horizontal, mark: "geoshape" }), /^mark must be bar, line, area, point, circle, tick, arc, radar or radial\.$/);
  assert.match(refusal({ ...stacked, encoding: { ...stacked.encoding, y: { field: "v", type: "quantitative", stack: "normalize" } } }), /stack must be/);
  assert.match(refusal({ ...stacked, encoding: { ...stacked.encoding, color: undefined } }), /needs encoding\.color/);
  assert.match(refusal({ ...stacked, mark: "line" }), /only supported for bar/);
  assert.match(refusal({ ...radial, encoding: {} }), /radial chart needs encoding\.theta/);
  assert.match(refusal({ ...radial, max: 0 }), /positive number/);
  assert.match(refusal({ ...horizontal, max: 3 }), /only supported for radial/);
  assert.match(refusal({ ...radar, encoding: { x: radar.encoding.x } }), /needs encoding\.x and encoding\.y/);
  assert.match(refusal({ ...radar, transform: [] }), /"transform" is not supported/);
});

test("renderers draw each shape with theme colors, escaped text and no active content", () => {
  const radarSvg = renderChartSvg(ok(radar), DARK_CHART_PALETTE);
  assert.equal((radarSvg.match(/<polygon[^>]*fill-opacity/g) ?? []).length, 2);
  assert.ok(radarSvg.includes(DARK_CHART_PALETTE.series[0]!) && radarSvg.includes(DARK_CHART_PALETTE.series[1]!));
  assert.ok(radarSvg.includes(`fill="${DARK_CHART_PALETTE.background}"`));
  const radialSvg = renderChartSvg(ok(radial), LIGHT_CHART_PALETTE);
  assert.ok(radialSvg.includes(`stroke="${LIGHT_CHART_PALETTE.grid}"`) && radialSvg.includes("30 / 50 (60%)"));
  const rects = (svg: string) => [...svg.slice(svg.indexOf("</title>") + 8).replace(/^<rect[^>]*\/>/, "").matchAll(/<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)" fill="#/g)].map((m) => m.slice(1).map(Number));
  const bars = rects(renderChartSvg(ok(stacked)));
  assert.equal(bars.length, 3);
  assert.ok(Math.abs(bars[0]![1]! - (bars[1]![1]! + bars[1]![3]!)) < 0.05, "the second series sits on top of the first");
  assert.equal(bars[0]![0], bars[1]![0]);
  const hbars = rects(renderChartSvg(ok(horizontal)));
  assert.equal(hbars.length, 2);
  assert.ok(hbars[1]![2]! > hbars[0]![2]!, "bars run left to right, longer for larger values");
  const hostile = renderChartSvg(ok({ ...radar, data: { values: SKILLS.map((r) => ({ ...r, skill: `<script>${r.skill}` })) } }));
  assert.doesNotMatch(hostile, /<script|<foreignObject|href=|<image|<a\b/i);
});

test("shape limits throw the render error instead of drawing nonsense", () => {
  assert.throws(() => renderChartSvg(ok({ ...radar, data: { values: SKILLS.slice(0, 2) } })), /at least 3 categories/);
  const rings = Array.from({ length: 7 }, (_, i) => ({ g: `g${i}`, done: 1 }));
  const many = { ...radial, data: { values: rings }, encoding: { ...radial.encoding, color: { field: "g" } } };
  assert.throws(() => renderChartSvg(ok(many)), /at most 6 rings/);
});

test("data tables carry the aggregated values", () => {
  assert.deepEqual(chartDataTable(ok(radar)).headers, ["skill", "who", "score"]);
  assert.deepEqual(chartDataTable(ok(radar)).rows[0], ["Speed", "A", "8"]);
  assert.deepEqual(chartDataTable(ok(stacked)).rows.length, 3);
  assert.deepEqual(chartDataTable(ok(horizontal)).rows, [["Cat", "3"], ["Dog", "5"]]);
  assert.deepEqual(chartDataTable(ok(radial)).rows, [["1", "30"]]);
  const big = chartDataTable(ok({ ...horizontal, data: { values: Array.from({ length: 300 }, (_, i) => ({ pet: `p${i}`, n: i })) } }));
  assert.equal(big.rows.length, 200);
  assert.equal(big.truncated, true);
});

test("ChartBlock shows a labelled data table for each shape, and refuses others", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    for (const [spec, caption, cells] of [
      [radar, "Skills", 18],
      [radial, "Progress", 2],
      [stacked, "Sales", 9],
      [horizontal, "Pets", 4],
    ] as const) {
      await act(async () => root.render(<ChartBlock source={JSON.stringify(spec)} />));
      assert.ok(container.querySelector("[data-chart-block]"), caption);
      assert.equal(container.querySelector("[data-chart-error]"), null, caption);
      const table = container.querySelector('[data-testid="chart-data-table"]')!;
      assert.equal(table.getAttribute("aria-label"), caption);
      assert.equal(table.getAttribute("role"), "table");
      assert.ok(table.querySelectorAll('[role="columnheader"]').length >= 2);
      assert.equal(table.querySelectorAll('[role="cell"]').length, cells, caption);
    }
    await act(async () => root.render(<ChartBlock source={JSON.stringify({ ...horizontal, mark: "geoshape" })} />));
    assert.match(container.textContent!, /Chart not rendered: mark must be/);
    assert.equal(container.querySelector('[data-testid="chart-data-table"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});
