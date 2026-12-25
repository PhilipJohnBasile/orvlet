// Row 2303 (specs/engine-model-tuning.md, "App"): the Tune for this Mac panel with the Host facade mocked at
// the ServiceProvider boundary. Mounting asks for the saved result and the sampling sources only; Start sends the
// chosen goal; a saved profile shows the applied-profile badge and before/after table; Revert asks the Engine to
// drop it and the badge goes away.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/modelTuningPanel.row2303.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

Object.assign(globalThis, { React, localStorage: testDom.window.localStorage });
mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: { useSettings: () => ({ settings: {}, update: async () => {} }) },
});
const { ModelTuningPanel } = await import("../src/settings/local-models/ModelTuningPanel.js");
const { ServiceProvider } = await import("../src/hooks/useServices.js");
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");

const measure = (rate: number) => ({
  shortPrefillTokensPerSecond: rate,
  shortDecodeTokensPerSecond: rate / 10,
  longPrefillTokensPerSecond: rate * 2,
  longDecodeTokensPerSecond: rate / 20,
  tokens: [[1, 2, 3]],
});
const PROFILE = {
  key: { modelIdentity: "m", chip: "Test chip", engineVersion: "1" },
  goal: "fastest",
  chosen: { prefillChunk: 2048, kvPrecision: "int8" },
  baseline: measure(100),
  result: measure(150),
  candidates: [
    { knobs: {}, status: "baseline" },
    { knobs: { prefillChunk: 2048 }, status: "passed" },
    { knobs: { kvPrecision: "int4" }, status: "rejected", reason: "different output" },
  ],
  createdAt: "2026-10-26T10:00:00.000Z",
};

test("Tune for this Mac starts with the chosen goal, shows the badge and table, and Revert clears them", async () => {
  const requests: Array<Record<string, unknown>> = [];
  let saved = false;
  const service = {
    async orvletEngineTuning(request: Record<string, unknown>) {
      requests.push(request);
      if (request.action === "sampling") return { sampling: [{ name: "top_p", value: 0.95, source: "model card" }] };
      if (request.action === "start") {
        saved = true;
        return { progress: { phase: "done", index: 3, total: 3, candidates: [], profile: PROFILE } };
      }
      if (request.action === "revert") {
        saved = false;
        return { reverted: true };
      }
      return { progress: { phase: saved ? "done" : "idle", index: 0, total: 0, candidates: [], profile: saved ? PROFILE : null } };
    },
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ServiceProvider services={{ providerSettingsService: service } as never}>
          <OrvletIntlProvider>
            <ModelTuningPanel model="library/mlx/m" disabled={false} onBusy={() => {}} onError={(message) => assert.fail(message)} />
          </OrvletIntlProvider>
        </ServiceProvider>,
      );
    });
    assert.deepEqual(requests.map((r) => r.action).filter((a) => a !== "history" && a !== "taskPresets" && a !== "status"), ["result", "sampling"], "mounting only reads the saved result and sampling sources");
    assert.match(container.textContent ?? "", /No tuning saved/u);
    assert.equal(container.querySelector('[data-testid="orvlet-engine-tuning-badge"]'), null);
    assert.match(container.querySelector('[data-testid="orvlet-engine-sampling-sources"]')?.textContent ?? "", /top_p 0\.95 \(model card\)/u);

    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="orvlet-engine-tune"]')!.click());
    assert.deepEqual(requests.find((r) => r.action === "start"), { action: "start", model: "library/mlx/m", goal: "fastest", budget: "quick" });
    assert.ok(container.querySelector('[data-testid="orvlet-engine-tuning-badge"]'), "the applied-profile badge shows");
    const result = container.querySelector('[data-testid="orvlet-engine-tuning-result"]')!.textContent ?? "";
    assert.match(result, /prefill chunk 2048, KV cache int8/u);
    assert.match(result, /Before/u);
    assert.match(result, /150\.0/u);
    assert.match(result, /1 gave different output/u);

    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="orvlet-engine-tune-revert"]')!.click());
    assert.ok(requests.some((r) => r.action === "revert" && r.model === "library/mlx/m"));
    assert.equal(container.querySelector('[data-testid="orvlet-engine-tuning-badge"]'), null, "Revert removes the badge");
    assert.match(container.textContent ?? "", /No tuning saved/u);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
