// A2UI v1.0 and v0.8 surfaces draw with Orvlet controls (specs/a2ui-surfaces.md, "Versions").
// Run with: cd packages/ui && pnpm exec tsx --test test/a2uiVersionsSurface.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { A2UI_V1_BASIC_CATALOG_ID } from "@orvlet/shared/a2ui";
import { A2uiSurfaceBlock } from "../src/a2ui/A2uiSurfaceBlock.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";

const V1 = [
  {
    version: "1.0",
    createSurface: {
      surfaceId: "v1",
      catalogId: A2UI_V1_BASIC_CATALOG_ID,
      components: [
        { id: "root", component: "Column", children: ["hello", "list", "foreign"] },
        { id: "hello", component: "Text", text: { "@call": "formatString", args: { value: "Hello ${/who}" } } },
        { id: "list", component: "List", children: { componentId: "row", path: "/items" } },
        { id: "row", component: "Text", text: { "@call": "formatString", args: { value: "${@index(offset: 1)}. ${name}" } } },
        { id: "foreign", component: "Chart", catalogId: "https://example.com/charts" },
      ],
      dataModel: { who: "v1", items: [{ name: "one" }, { name: "two" }] },
    },
  },
  { version: "1.0", callRendererFunction: { functionCallId: "f", callFunction: { "@call": "email", catalogId: A2UI_V1_BASIC_CATALOG_ID, args: { value: "a@b.co" } } } },
];
const V08 = [
  { surfaceUpdate: { surfaceId: "old", components: [
    { id: "root", component: { Column: { children: { explicitList: ["t", "box"] } } } },
    { id: "t", component: { Text: { usageHint: "h3", text: { literalString: "Legacy title" } } } },
    { id: "box", component: { CheckBox: { label: { literalString: "Agree" }, value: { path: "/agree", literalBoolean: true } } } },
  ] } },
  { beginRendering: { surfaceId: "old", root: "root" } },
];

test("v1.0 and v0.8 sources draw with Orvlet controls and refusals stay visible", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <InteractiveAnswerStateProvider scopeKey="owner">
          <A2uiSurfaceBlock source={JSON.stringify(V1)} sourceLabel="v1" stateKey="v1" scope={null} />
          <A2uiSurfaceBlock source={V08.map((message) => JSON.stringify(message)).join("\n")} sourceLabel="v08" stateKey="v08" scope={null} />
        </InteractiveAnswerStateProvider>,
      ),
    );
    const text = container.textContent!;
    assert.match(text, /Hello v1/u);
    assert.match(text, /1\. one.*2\. two/su);
    assert.match(text, /Component foreign uses catalog https:\/\/example\.com\/charts, which Orvlet does not render/u);
    assert.match(text, /Answered 1 function call locally; responses are not sent/u);
    assert.match(text, /Legacy title/u);
    const checkbox = container.querySelector('[data-a2ui-id="box"] [role="checkbox"]') as HTMLElement | null;
    assert.ok(checkbox, "the v0.8 CheckBox renders");
    assert.equal(checkbox.getAttribute("aria-checked"), "true", "the literal initializes the bound path");
  } finally {
    await act(async () => root.unmount());
  }
});
