// The typed vegachart catalog entry (specs/a2ui-surfaces.md, "The vegachart catalog"): Orvlet's
// own id and VegaChart/spec contract; no public A2UI catalog exists to import. Run with:
// cd packages/shared && pnpm exec tsx --test test/a2ui-catalogs.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  A2UI_BASIC_CATALOG_ID,
  A2UI_VEGACHART_CATALOG,
  A2UI_VEGACHART_CATALOG_ID,
  a2uiCatalogComponentContract,
  a2uiCatalogEntry,
  a2uiCatalogSupportsComponent,
  readA2uiVegaChartProps,
} from "../src/a2ui/index.js";

test("the vegachart catalog entry owns its id, component name and required spec property", () => {
  assert.equal(A2UI_VEGACHART_CATALOG.id, A2UI_VEGACHART_CATALOG_ID);
  assert.equal(A2UI_VEGACHART_CATALOG.components.length, 1);
  const chart = A2UI_VEGACHART_CATALOG.components[0]!;
  assert.equal(chart.name, "VegaChart");
  assert.deepEqual(chart.props.map((prop) => [prop.name, prop.required, prop.kind]), [["spec", true, "chart-spec"]]);
  assert.equal(a2uiCatalogEntry(A2UI_VEGACHART_CATALOG_ID), A2UI_VEGACHART_CATALOG);
  assert.equal(a2uiCatalogEntry("https://example.com/vegachart/v1/catalog.json"), A2UI_VEGACHART_CATALOG);
  assert.equal(a2uiCatalogEntry(A2UI_BASIC_CATALOG_ID), null);
  assert.equal(a2uiCatalogEntry("https://example.com/vegacharts/catalog.json"), null, "the segment is exact");
  assert.equal(a2uiCatalogSupportsComponent(A2UI_VEGACHART_CATALOG_ID, "VegaChart"), true);
  assert.equal(a2uiCatalogSupportsComponent(A2UI_BASIC_CATALOG_ID, "VegaChart"), false);
  assert.equal(a2uiCatalogComponentContract(A2UI_VEGACHART_CATALOG_ID, "Chart"), null);
});

test("the VegaChart props contract accepts an object, JSON text or a binding and refuses the rest", () => {
  assert.deepEqual(readA2uiVegaChartProps({ spec: { mark: "bar" } }), { ok: true, spec: { mark: "bar" } });
  assert.deepEqual(readA2uiVegaChartProps({ spec: '{"mark":"bar"}' }), { ok: true, spec: '{"mark":"bar"}' });
  assert.deepEqual(readA2uiVegaChartProps({ spec: { path: "/chart" } }), { ok: true, spec: { path: "/chart" } });
  for (const props of [{}, { spec: null }, { spec: 42 }, { spec: true }]) {
    assert.deepEqual(readA2uiVegaChartProps(props), { ok: false, reason: "it needs a spec object or JSON text" });
  }
});
