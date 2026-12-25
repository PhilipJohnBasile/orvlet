// Run with: pnpm exec tsx --test packages/ui/test/autoVisualize.test.ts
// Autovisualiser (specs/inline-visualization.md): table detection in CSV, TSV and JSON, type
// inference, the chart proposal rules, and the cases where nothing is offered.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  columnKind,
  detectTable,
  parseDelimited,
  proposeChart,
  proposeChartSource,
} from "../src/visualization/autoVisualize.js";
import { parseChartSpec } from "../src/visualization/chartSpec.js";
import { renderChartSvg } from "../src/visualization/renderChartSvg.js";

test("RFC 4180 fields: quotes, escaped quotes, delimiters and newlines inside quotes", () => {
  assert.deepEqual(parseDelimited('a,"b, c","say ""hi"""\n1,"x\ny",3', ","), [
    ["a", "b, c", 'say "hi"'],
    ["1", "x\ny", "3"],
  ]);
});

test("CSV, TSV, Read output with line numbers and JSON arrays are detected", () => {
  const csv = detectTable("region,sales\nNorth,10\nSouth,20\n");
  assert.deepEqual(csv?.columns, ["region", "sales"]);
  assert.equal(csv?.rows.length, 2);
  const tsv = detectTable("name\tscore\na\t1\nb\t2");
  assert.deepEqual(tsv?.columns, ["name", "score"]);
  const read = detectTable("     1\tmonth,visits\n     2\t2026-01,100\n     3\t2026-02,150\n");
  assert.deepEqual(read?.columns, ["month", "visits"]);
  const json = detectTable('[{"k":"a","v":1},{"k":"b","v":2}]');
  assert.deepEqual(json?.columns, ["k", "v"]);
  const wrapped = detectTable('{"results":[{"k":"a","v":1},{"k":"b","v":2}]}');
  assert.equal(wrapped?.rows.length, 2);
});

test("text that is not a table offers nothing", () => {
  assert.equal(detectTable("hello world\nthis is prose, with a comma"), null);
  assert.equal(detectTable('{"a":1}'), null);
  assert.equal(detectTable('[{"a":{"nested":true}},{"a":1}]'), null);
  assert.equal(proposeChartSource("name,team\nann,red\nbob,blue\n"), null); // no numbers
  assert.equal(proposeChartSource(""), null);
});

test("column kinds: numbers, dates, years, categories and identifiers", () => {
  const table = detectTable("id,year,day,city,amount\n1,2021,2026-01-01,Rome,\"1,200\"\n2,2022,2026-01-02,Oslo,300\n3,2023,2026-01-03,Rome,50")!;
  assert.equal(columnKind(table, "id"), "id");
  assert.equal(columnKind(table, "year"), "date");
  assert.equal(columnKind(table, "day"), "date");
  assert.equal(columnKind(table, "city"), "category");
  assert.equal(columnKind(table, "amount"), "number");
});

test("proposals: line over dates, bar by category, scatter, single series", () => {
  const line = proposeChart(detectTable("month,visits,signups\n2026-01,100,5\n2026-02,150,9\n2026-03,120,7")!);
  assert.equal(line?.mark, "line");
  assert.deepEqual((line!.encoding as { color?: unknown }).color, { field: "series", title: "Series" });
  const bar = proposeChart(detectTable("city,sales\nRome,10\nOslo,20\nRome,5")!);
  assert.equal(bar?.mark, "bar");
  assert.equal((bar!.encoding as { y: { aggregate: string } }).y.aggregate, "sum");
  const scatter = proposeChart(detectTable("height,weight\n170,65\n180,80\n160,55")!);
  assert.equal(scatter?.mark, "point");
  const single = proposeChart(detectTable('[{"latency":12},{"latency":15},{"latency":9}]')!);
  assert.equal(single?.mark, "bar");
});

test("every proposal is valid in the chart subset and renders", () => {
  for (const text of [
    "month,visits\n2026-01,100\n2026-02,150",
    "city,sales\nRome,10\nOslo,20",
    "height,weight\n170,65\n180,80",
    '[{"latency":12},{"latency":15}]',
  ]) {
    const source = proposeChartSource(text);
    assert.ok(source, text);
    const parsed = parseChartSpec(source);
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
    assert.match(renderChartSvg(parsed.spec), /^<svg /);
  }
  // Deterministic for the same text.
  assert.equal(proposeChartSource("city,sales\nRome,10\nOslo,20"), proposeChartSource("city,sales\nRome,10\nOslo,20"));
});
