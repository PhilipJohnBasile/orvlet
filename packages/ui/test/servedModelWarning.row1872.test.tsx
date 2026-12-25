// Row 1872 (specs/model-cost-and-budgets.md, "Served-model warning"): when the server served a
// model other than the configured one, the task header shows a visible warning naming both; a
// non-plain reported value is named "unknown model", never verbatim; nothing is shown when the
// reported models match or none was reported.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/servedModelWarning.row1872.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { findServedModelMismatches } from "../src/lib/servingModelEndpoints.js";
import { ServedModelWarningView } from "../src/task-cost/ServedModelWarning.js";

const UNKNOWN = "unknown model";

test("mismatches: only served models that differ from the configured one are listed", () => {
  const mismatches = findServedModelMismatches(
    [
      { providerId: "p", modelId: "configured-a", servedModelIds: ["configured-a"] },
      {
        providerId: "orvlet-engine",
        modelId: "library/my-models/mlx-community--Qwen3.8-27B-4bit",
        servedModelIds: ["library/my-models/mlx-community--Qwen3.8-27B-4bit"],
      },
      { providerId: "p", modelId: "configured-b", servedModelIds: ["served-b"] },
      { providerId: "p", modelId: "configured-c" },
      { providerId: "p", modelId: "configured-d", servedModelIds: [] },
      { providerId: "p", modelId: "configured-e", servedModelIds: ["served-e1", "served-e2"] },
    ],
    UNKNOWN,
  );
  assert.deepEqual(mismatches, [
    { configuredModelId: "configured-b", servedText: "served-b" },
    { configuredModelId: "configured-e", servedText: "served-e1, served-e2" },
  ]);
});

test("mismatches: a path-like reported value is named unknown, never shown verbatim", () => {
  const pathValue = "/Users/someone/models/secret-name.gguf";
  const mismatches = findServedModelMismatches(
    [{ providerId: "p", modelId: "configured", servedModelIds: [pathValue] }],
    UNKNOWN,
  );
  assert.deepEqual(mismatches, [{ configuredModelId: "configured", servedText: UNKNOWN }]);
  assert.equal(JSON.stringify(mismatches).includes("someone"), false);
});

test("the warning names both models and renders nothing without a mismatch", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <OrvletIntlProvider>
        <ServedModelWarningView
          mismatches={[{ configuredModelId: "big-model", servedText: "small-model" }]}
        />
      </OrvletIntlProvider>,
    );
  });
  const warning = container.querySelector("[data-served-model-warning]");
  assert.ok(warning, "the warning is rendered");
  assert.match(warning.textContent ?? "", /small-model/);
  assert.match(warning.textContent ?? "", /big-model/);
  await act(async () => {
    root.render(
      <OrvletIntlProvider>
        <ServedModelWarningView mismatches={[]} />
      </OrvletIntlProvider>,
    );
  });
  assert.equal(container.querySelector("[data-served-model-warning]"), null);
  root.unmount();
});
