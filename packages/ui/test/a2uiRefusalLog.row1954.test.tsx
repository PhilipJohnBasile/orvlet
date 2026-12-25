// Row 1954: a refused A2UI surface joins the local card-refusal log with the answer's model.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { A2uiSurfaceBlock } from "../src/a2ui/A2uiSurfaceBlock.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";
import { useCardRefusalLogStore } from "../src/store/cardRefusalLogStore.js";

const bar = {
  title: "Fruit",
  data: { values: [{ fruit: "Apple", n: 3 }] },
  mark: "bar",
  encoding: { x: { field: "fruit", type: "nominal" }, y: { field: "n", type: "quantitative" } },
};
const messages = [
  { version: "v0.9", createSurface: { surfaceId: "charts", catalogId: "urn:orvlet:a2ui:catalog:vegachart:v1" } },
  {
    version: "v0.9",
    updateComponents: {
      surfaceId: "charts",
      components: [
        { id: "root", component: "Column", children: ["lit", "bad"] },
        { id: "lit", component: "VegaChart", spec: bar },
        { id: "bad", component: "VegaChart", spec: { ...bar, data: { url: "https://example.com/data.json" } } },
      ],
    },
  },
];

test("a refused A2UI VegaChart is recorded once with the answer's model and a field path", async () => {
  useCardRefusalLogStore.getState().clear();
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <InteractiveAnswerStateProvider scopeKey="owner">
          <A2uiSurfaceBlock
            source={JSON.stringify(messages)}
            sourceLabel="this answer"
            stateKey="row1954-a2ui"
            scope={null}
            refusalAttribution={{ model: "model-1954", profile: "provider-1954" }}
          />
        </InteractiveAnswerStateProvider>,
      ),
    );
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    const entries = useCardRefusalLogStore.getState().log.entries;
    assert.deepEqual(
      entries.map(({ model, profile, cardType, firstFieldPath }) => ({ model, profile, cardType, firstFieldPath })),
      [{ model: "model-1954", profile: "provider-1954", cardType: "a2ui/VegaChart", firstFieldPath: "charts/bad/spec" }],
    );
    // Re-rendering the same source does not recount it.
    await act(async () =>
      root.render(
        <InteractiveAnswerStateProvider scopeKey="owner">
          <A2uiSurfaceBlock
            source={JSON.stringify(messages)}
            sourceLabel="this answer"
            stateKey="row1954-a2ui"
            scope={null}
            refusalAttribution={{ model: "model-1954", profile: "provider-1954" }}
          />
        </InteractiveAnswerStateProvider>,
      ),
    );
    assert.equal(useCardRefusalLogStore.getState().log.entries.length, 1);
  } finally {
    await act(async () => root.unmount());
    useCardRefusalLogStore.getState().clear();
  }
});
