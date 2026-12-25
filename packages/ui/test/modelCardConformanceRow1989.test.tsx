// Row 1989: the conformance notice in the tuning panel, Host facade mocked at the ServiceProvider boundary.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test --experimental-test-module-mocks packages/ui/test/modelCardConformanceRow1989.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

Object.assign(globalThis, { React, localStorage: testDom.window.localStorage });
const updates: Array<Record<string, unknown>> = [];
mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: {
    useSettings: () => ({
      settings: { orvletEnginePresets: [{ model: "library/mlx/Qwen3-8B", topK: 40 }] },
      update: async (patch: Record<string, unknown>) => void updates.push(patch),
    }),
  },
});
const { ModelTuningPanel } = await import("../src/settings/local-models/ModelTuningPanel.js");
const { ServiceProvider } = await import("../src/hooks/useServices.js");
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");

async function mountWith(sampling: unknown[], card: unknown) {
  const service = {
    async orvletEngineTuning(request: Record<string, unknown>) {
      if (request.action === "sampling") return { sampling, card };
      return { progress: { phase: "idle", index: 0, total: 0, candidates: [], profile: null } };
    },
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ServiceProvider services={{ providerSettingsService: service } as never}>
        <OrvletIntlProvider>
          <ModelTuningPanel model="library/mlx/Qwen3-8B" disabled={false} onBusy={() => {}} onError={(m) => assert.fail(m)} />
        </OrvletIntlProvider>
      </ServiceProvider>,
    );
  });
  return { container, root };
}

test("a low temperature on a Qwen3 model warns and Apply writes the card value, keeping other overrides", async () => {
  const { container, root } = await mountWith(
    [{ name: "temperature", value: 0.1, source: "override" }, { name: "top_k", value: 40, source: "override" }],
    { temperature: 0.6, modelType: "qwen3" },
  );
  try {
    const notice = container.querySelector('[data-testid="orvlet-engine-card-conformance"]');
    assert.match(notice?.textContent ?? "", /low for a thinking model/u);
    await act(async () => void container.querySelector<HTMLButtonElement>('[data-testid="orvlet-engine-card-apply"]')!.click());
    const presets = updates[0]?.orvletEnginePresets as Array<Record<string, unknown>>;
    assert.deepEqual(presets, [{ model: "library/mlx/Qwen3-8B", topK: 40, temperature: 0.6 }]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("matching values and a missing card show no notice", async () => {
  const matching = await mountWith([{ name: "temperature", value: 0.6, source: "model card" }], { temperature: 0.6, modelType: "qwen3" });
  assert.equal(matching.container.querySelector('[data-testid="orvlet-engine-card-conformance"]'), null);
  const none = await mountWith([{ name: "temperature", value: 0.1, source: "override" }], undefined);
  assert.equal(none.container.querySelector('[data-testid="orvlet-engine-card-conformance"]'), null);
  await act(async () => {
    matching.root.unmount();
    none.root.unmount();
  });
});
