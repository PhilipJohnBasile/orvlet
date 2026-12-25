// Run with: pnpm exec tsx --test packages/ui/test/chartSpec.test.ts
// Inline charts (specs/inline-visualization.md): the Orvlet chart subset of Vega-Lite, and the SVG
// renderer (escaped text, no script, no external reference, sizes, aggregation, arcs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { isChartLanguage, parseChartSpec } from "../src/visualization/chartSpec.js";
import { formatNumber, niceTicks, renderChartSvg } from "../src/visualization/renderChartSvg.js";
import { parsePromptInjectionNote, formatPromptInjectionNote } from "@orvlet/shared/prompt-injection";

const BAR = {
  title: "Sales <by> region & \"quarter\"",
  data: {
    values: [
      { region: "North", quarter: "Q1", sales: 10 },
      { region: "North", quarter: "Q1", sales: 5 },
      { region: "South", quarter: "Q2", sales: 20 },
    ],
  },
  mark: "bar",
  encoding: {
    x: { field: "region", type: "nominal" },
    y: { field: "sales", type: "quantitative", aggregate: "sum" },
    color: { field: "quarter" },
  },
};

function svgOf(spec: unknown): string {
  const parsed = parseChartSpec(JSON.stringify(spec));
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
  return renderChartSvg(parsed.spec);
}

test("chart languages", () => {
  assert.equal(isChartLanguage("vega-lite"), true);
  assert.equal(isChartLanguage("VegaLite"), true);
  assert.equal(isChartLanguage("chart"), true);
  assert.equal(isChartLanguage("json"), false);
});

test("the subset refuses URLs, transforms, compositions and bad input", () => {
  const refuse = (spec: unknown, pattern: RegExp) => {
    const parsed = parseChartSpec(typeof spec === "string" ? spec : JSON.stringify(spec));
    assert.equal(parsed.ok, false);
    assert.match((parsed as { error: string }).error, pattern);
  };
  refuse({ ...BAR, data: { url: "https://example.com/data.csv" } }, /data\.url is never loaded/);
  refuse({ ...BAR, transform: [{ filter: "true" }] }, /"transform" is not supported/);
  refuse({ ...BAR, layer: [] }, /"layer" is not supported/);
  refuse({ ...BAR, mark: "geoshape" }, /mark must be/);
  refuse({ ...BAR, encoding: { x: BAR.encoding.x } }, /needs encoding\.x and encoding\.y/);
  refuse({ ...BAR, encoding: { ...BAR.encoding, y: { field: "sales", type: "quantitative", aggregate: "variance" } } }, /not supported/);
  refuse({ ...BAR, data: { values: Array.from({ length: 5001 }, () => ({ a: 1 })) } }, /more than 5000/);
  refuse("{ not json", /not valid JSON/);
  refuse({ ...BAR, data: { values: [1, 2] } }, /must be an object/);
});

test("the SVG is static: escaped text, no scripts, links or external references", () => {
  const svg = svgOf({ ...BAR, data: { values: [...BAR.data.values, { region: "<script>alert(1)</script>", quarter: "Q1", sales: 1 }] } });
  assert.ok(svg.startsWith("<svg xmlns=\"http://www.w3.org/2000/svg\""));
  assert.doesNotMatch(svg, /<script|<foreignObject|href=|url\(|<image|<a\b/i);
  assert.match(svg, /Sales &lt;by&gt; region &amp; &quot;quarter&quot;/);
  assert.match(svg, /&lt;script&gt;/);
  assert.match(svg, /viewBox="0 0 560 300"/);
});

test("aggregation sums per category and series", () => {
  const svg = svgOf(BAR);
  // Two series (Q1, Q2) in the legend, and North sums to 15 on a 0–20 axis.
  assert.match(svg, />Q1</);
  assert.match(svg, />Q2</);
  assert.match(svg, />20</);
  // Two bars (the background and legend swatches are not bars).
  assert.equal((svg.match(/<rect x="[\d.]+" y="[\d.]+" width="[\d.]+" height="[\d.]+" fill="#(?:4e79a7|f28e2b)"/g) ?? []).length, 2);
});

test("lines with temporal x, horizontal bars and arcs render", () => {
  const line = svgOf({
    data: { values: [{ d: "2026-01-01", v: 1 }, { d: "2026-02-01", v: 3 }, { d: "2026-03-01", v: 2 }] },
    mark: "line",
    encoding: { x: { field: "d", type: "temporal" }, y: { field: "v", type: "quantitative" } },
  });
  assert.match(line, /<path d="M[\d.]+ [\d.]+ L/);
  assert.match(line, />2026-01</);
  const horizontal = svgOf({
    data: { values: [{ name: "a", n: 2 }, { name: "b", n: 4 }] },
    mark: "bar",
    encoding: { y: { field: "name", type: "nominal" }, x: { field: "n", type: "quantitative" } },
  });
  assert.match(horizontal, /text-anchor="end"[^>]*>a</);
  const pie = svgOf({
    data: { values: [{ k: "x", v: 1 }, { k: "y", v: 3 }] },
    mark: "arc",
    encoding: { theta: { field: "v", type: "quantitative" }, color: { field: "k" } },
  });
  assert.equal((pie.match(/<path d="M/g) ?? []).length, 2);
  assert.match(pie, /75%/);
  const counted = svgOf({
    data: { values: [{ k: "x" }, { k: "x" }, { k: "y" }] },
    mark: "bar",
    encoding: { x: { field: "k", type: "nominal" }, y: { aggregate: "count", type: "quantitative" } },
  });
  assert.match(counted, />Count</);
});

test("number formatting and nice ticks", () => {
  assert.equal(formatNumber(1500000), "1.5M");
  assert.equal(formatNumber(12000), "12k");
  assert.equal(formatNumber(2.5), "2.5");
  assert.deepEqual(niceTicks(0, 20), [0, 5, 10, 15, 20]);
  assert.deepEqual(niceTicks(3, 3).length > 1, true);
});

test("prompt-injection notes are parsed and stripped for the badge", () => {
  const note = formatPromptInjectionNote("web", ["asks to ignore earlier instructions", "asks to send secrets or data somewhere"]);
  const parsed = parsePromptInjectionNote(`page text\n\n${note}`);
  assert.ok(parsed);
  assert.equal(parsed.text, "page text");
  assert.deepEqual(parsed.signals, ["asks to ignore earlier instructions", "asks to send secrets or data somewhere"]);
  assert.equal(parsePromptInjectionNote("no note"), null);
});

test("long category labels stay distinguishable when clipping would make them look the same", () => {
  const values = ["Car behind Door 1", "Car behind Door 2", "Car behind Door 3"].map((door, index) => ({ door, wins: index + 1 }));
  const svg = svgOf({ data: { values }, mark: "bar", encoding: { x: { field: "door", type: "nominal" }, y: { field: "wins", type: "quantitative" } } });
  for (const door of ["1", "2", "3"]) assert.ok(svg.includes(`>Car behi…Door ${door}<`), `Door ${door} label`);
  const plain = svgOf({ data: { values: [{ k: "A very long region name", v: 1 }, { k: "Short", v: 2 }] }, mark: "bar", encoding: { x: { field: "k", type: "nominal" }, y: { field: "v", type: "quantitative" } } });
  assert.ok(plain.includes(">A very long reg…<"), "distinct labels keep the plain clip");
});
