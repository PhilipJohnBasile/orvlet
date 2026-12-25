// Row 1954: A2UI refusals are named for the local card-refusal log (type and field path only).
import assert from "node:assert/strict";
import test from "node:test";
import { readA2uiDocument } from "@orvlet/shared/a2ui";
import { collectA2uiRefusals } from "../src/a2ui/a2uiRefusals.js";

const bar = {
  title: "Fruit",
  data: { values: [{ fruit: "Apple", n: 3 }] },
  mark: "bar",
  encoding: { x: { field: "fruit", type: "nominal" }, y: { field: "n", type: "quantitative" } },
};

function surface(components: unknown[]) {
  const messages = [
    { version: "v0.9", createSurface: { surfaceId: "charts", catalogId: "urn:orvlet:a2ui:catalog:vegachart:v1" } },
    { version: "v0.9", updateComponents: { surfaceId: "charts", components } },
  ];
  return readA2uiDocument(JSON.stringify(messages));
}

test("a refused VegaChart spec is named by surface, component and field path", () => {
  const document = surface([
    { id: "root", component: "Column", children: ["good", "bad"] },
    { id: "good", component: "VegaChart", spec: bar },
    { id: "bad", component: "VegaChart", spec: { ...bar, data: { url: "https://example.com/data.json" } } },
  ]);
  assert.deepEqual(collectA2uiRefusals(document), [
    { cardType: "a2ui/VegaChart", firstFieldPath: "charts/bad/spec" },
  ]);
});

test("an unsupported catalog and a rejected message are refusals too", () => {
  const document = readA2uiDocument(
    JSON.stringify([
      { version: "v0.9", createSurface: { surfaceId: "other", catalogId: "urn:example:unknown:v1" } },
      { version: "v0.9", updateComponents: { surfaceId: "other", components: [{ id: "root", component: "Column", children: [] }] } },
      { version: "v0.9", notAMessage: true },
    ]),
  );
  const refusals = collectA2uiRefusals(document);
  assert.ok(refusals.some((refusal) => refusal.firstFieldPath === "other/catalog"));
  assert.ok(refusals.some((refusal) => refusal.cardType === "a2ui" && refusal.firstFieldPath.startsWith("messages")));
});
