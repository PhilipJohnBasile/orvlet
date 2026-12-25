// Run with: pnpm exec tsx --tsconfig apps/orvlet-cli/packages/core/tsconfig.json --test apps/orvlet-cli/packages/core/test/chart.row2382.test.ts
// Chart (specs/chart-tool.md; ledger row 2382): deterministic SVG for bar, line and pie charts,
// escaped labels, negative values and the input rules.
import assert from "node:assert/strict";
import test from "node:test";
import { ChartInputSchema } from "@orvlet/contracts";
import { renderChartSvg } from "../src/tool/chart.js";

const data = [
  { label: "Jan", value: 12 },
  { label: "Feb", value: 18 },
  { label: "Mar", value: 7 },
];

test("the same input renders the same bytes, for all three kinds", () => {
  for (const kind of ["bar", "line", "pie"] as const) {
    const first = renderChartSvg({ title: "Sales", kind, data });
    const second = renderChartSvg({ title: "Sales", kind, data });
    assert.equal(first, second, kind);
    assert.match(first, /^<svg /u);
    assert.match(first, /<\/svg>$/u);
    assert.match(first, /Sales/u);
    assert.equal(first.includes("NaN"), false, kind);
  }
  assert.match(renderChartSvg({ title: "Sales", kind: "bar", data }), /<rect /u);
  assert.match(renderChartSvg({ title: "Sales", kind: "line", data }), /<polyline /u);
  assert.match(renderChartSvg({ title: "Sales", kind: "pie", data }), /<path /u);
});

test("labels and the title are escaped, and long labels are shortened", () => {
  const svg = renderChartSvg({ title: "A & B <chart>", kind: "bar", data: [{ label: "a < b & c", value: 1 }, { label: "x".repeat(60), value: 2 }] });
  assert.match(svg, /A &amp; B &lt;chart&gt;/u);
  assert.match(svg, /a &lt; b &amp; c/u);
  assert.equal(svg.includes("< b & c"), false);
  assert.match(svg, /…/u);
});

test("negative values keep a zero baseline instead of disappearing", () => {
  const svg = renderChartSvg({ title: "Delta", kind: "bar", data: [{ label: "up", value: 4 }, { label: "down", value: -3 }] });
  assert.match(svg, /-3/u);
  assert.equal(svg.includes("NaN"), false);
  // Two bars are drawn, including one below the zero line.
  assert.equal((svg.match(/<rect x=/gu) ?? []).length, 2);
});

test("input rules: 1 to 50 points, pie values of zero or more, at least one positive slice", () => {
  assert.equal(ChartInputSchema.safeParse({ kind: "bar", data }).success, true);
  assert.equal(ChartInputSchema.safeParse({ kind: "bar", data: [] }).success, false);
  assert.equal(ChartInputSchema.safeParse({ kind: "bar", data: Array.from({ length: 51 }, (_, index) => ({ label: `p${index}`, value: index })) }).success, false);
  assert.equal(ChartInputSchema.safeParse({ kind: "pie", data: [{ label: "a", value: -1 }] }).success, false);
  assert.equal(ChartInputSchema.safeParse({ kind: "pie", data: [{ label: "a", value: 0 }] }).success, false);
  assert.equal(ChartInputSchema.safeParse({ kind: "pie", data: [{ label: "a", value: 0 }, { label: "b", value: 2 }] }).success, true);
  assert.equal(ChartInputSchema.safeParse({ kind: "radar", data }).success, false);
  assert.equal(ChartInputSchema.safeParse({ kind: "bar", data, extra: true }).success, false);
});
