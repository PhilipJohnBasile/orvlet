// A2UI vegachart catalog (specs/a2ui-surfaces.md, "The vegachart catalog"): VegaChart draws through
// Orvlet's validated Vega-Lite subset; anything outside it is a named placeholder. No network.
// Run with: cd packages/ui && pnpm exec tsx --test test/a2uiVegaChartSurface.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { A2UI_BASIC_CATALOG_ID, A2UI_VEGACHART_CATALOG_ID } from "@orvlet/shared/a2ui";
import { A2uiSurfaceBlock } from "../src/a2ui/A2uiSurfaceBlock.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";

const bar = (values: unknown[] = [{ fruit: "Apple", n: 3 }, { fruit: "Pear", n: 5 }]) => ({
  title: "Fruit",
  data: { values },
  mark: "bar",
  encoding: { x: { field: "fruit", type: "nominal" }, y: { field: "n", type: "quantitative" } },
});
const surface = (components: unknown[], dataModel?: unknown, catalogId = A2UI_VEGACHART_CATALOG_ID) => [
  { version: "v0.9", createSurface: { surfaceId: "v", catalogId } },
  { version: "v0.9", updateComponents: { surfaceId: "v", components: [{ id: "root", component: "Column", children: components.map((c) => (c as { id: string }).id) }, ...components] } },
  ...(dataModel ? [{ version: "v0.9", updateDataModel: { surfaceId: "v", value: dataModel } }] : []),
];

test("VegaChart draws valid specs from an object, a string and a binding; others are named placeholders", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const originalFetch = globalThis.fetch;
  const fetches: unknown[] = [];
  globalThis.fetch = (async (...args: unknown[]) => (fetches.push(args), new Response("{}"))) as typeof fetch;
  const draw = (messages: unknown[], key: string) =>
    act(async () =>
      root.render(
        <InteractiveAnswerStateProvider scopeKey="owner">
          <A2uiSurfaceBlock source={JSON.stringify(messages)} sourceLabel="charts" stateKey={key} scope={null} />
        </InteractiveAnswerStateProvider>,
      ),
    );
  const placeholders = () => [...container.querySelectorAll("[data-a2ui-placeholder]")].map((node) => node.textContent);
  try {
    await draw(
      surface(
        [
          { id: "lit", component: "VegaChart", spec: bar() },
          { id: "str", component: "VegaChart", spec: JSON.stringify(bar([{ fruit: "Fig", n: 9 }])) },
          { id: "bound", component: "VegaChart", spec: { path: "/chart" } },
        ],
        { chart: bar([{ fruit: "Plum", n: 7 }]) },
      ),
      "ok",
    );
    assert.equal(container.querySelectorAll("[data-chart-block]").length, 3, "three charts through the inline chart renderer");
    assert.deepEqual(placeholders(), []);
    const tables = [...container.querySelectorAll('[data-testid="chart-data-table"]')].map((table) => table.textContent!);
    assert.match(tables[0]!, /Apple.*3.*Pear.*5/su);
    assert.match(tables[1]!, /Fig.*9/su);
    assert.match(tables[2]!, /Plum.*7/su, "a data-model binding supplies the spec");

    const bad = (spec: unknown) => draw(surface([{ id: "c", component: "VegaChart", spec }]), `bad-${placeholders().length}-${JSON.stringify(spec)?.length}`);
    await bad({ ...bar(), data: { url: "https://example.com/data.json" } });
    assert.match(placeholders()[0]!, /^VegaChart is not shown: .*data\.url is never loaded/u);
    await bad({ ...bar(), transform: [{ filter: "datum.n > 1" }] });
    assert.match(placeholders()[0]!, /^VegaChart is not shown: "transform" is not supported/u);
    await bad({ ...bar(), mark: "geoshape" });
    assert.match(placeholders()[0]!, /^VegaChart is not shown: mark must be/u);
    await bad({ ...bar(), layer: [] });
    assert.match(placeholders()[0]!, /"layer" is not supported/u);
    await bad({ ...bar(Array.from({ length: 5_001 }, (_, i) => ({ fruit: `f${i}`, n: i }))) });
    assert.match(placeholders()[0]!, /more than 5000 data rows/u);
    await bad("{not json");
    assert.match(placeholders()[0]!, /not valid JSON/u);
    await bad(42);
    assert.match(placeholders()[0]!, /needs a spec object or JSON text/u);
    await draw(surface([{ id: "c", component: "VegaChart" }]), "missing");
    assert.match(placeholders()[0]!, /^VegaChart is not shown: it needs a spec object or JSON text\.$/u);
    assert.equal(container.querySelectorAll("[data-chart-block]").length, 0, "nothing is drawn for a refused spec");
    assert.equal(container.querySelectorAll("img").length, 0);

    await draw(surface([{ id: "c", component: "VegaChart", spec: bar() }], undefined, A2UI_BASIC_CATALOG_ID), "basic");
    assert.match(container.textContent!, /VegaChart needs the vegachart catalog/u);
    await draw(
      [
        { version: "1.0", createSurface: { surfaceId: "m", catalogId: A2UI_BASIC_CATALOG_ID.replace("v0_9", "v1_0"), components: [
          { id: "root", component: "Column", children: ["chart", "plain"] },
          { id: "chart", component: "VegaChart", catalogId: A2UI_VEGACHART_CATALOG_ID, spec: bar() },
          { id: "plain", component: "VegaChart", spec: bar() },
        ] } },
      ],
      "mixed",
    );
    assert.equal(container.querySelectorAll("[data-chart-block]").length, 1, "only the vegachart-catalog component draws");
    assert.deepEqual(placeholders(), ["VegaChart needs the vegachart catalog."]);
    assert.equal(fetches.length, 0, "no network request");
  } finally {
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
  }
});
