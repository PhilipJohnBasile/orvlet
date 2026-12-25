import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { RequestRouting } from "../src/session-diagnostics/RequestRouting.js";
import { classifyHybridRoute } from "@orvlet/shared/hybrid-routing";

for (const regime of ["simple", "complex", "loaded"] as const) {
  test(`inspector renders backend, reason and classification for ${regime}`, async () => {
    const hybrid = await classifyHybridRoute({ cpuLoadPerCore: regime === "loaded" ? 1 : 0 }, async () => regime);
    const element = testDom.window.document.createElement("div");
    const root = createRoot(element);
    try {
      await act(async () => root.render(<RequestRouting routing={{
        tier: "standard", difficulty: "simple", candidates: 2, signals: [], reason: "Routing decision",
        model: { providerId: hybrid.backend, modelId: "answering-model" }, hybrid,
      }} />));
      assert.match(element.textContent ?? "", /answering-model/);
      assert.ok(element.textContent?.includes(`Backend: ${hybrid.backend}`));
      assert.ok(element.textContent?.includes(hybrid.reason));
      assert.ok(element.textContent?.includes(`Local classification: ${hybrid.classification}`));
    } finally { await act(async () => root.unmount()); }
  });
}

import { modelDisplayNameFields, buildRegistryModelSelectGroups } from "../src/lib/modelSelectionGroups.js";
import { HYBRID_MODEL_ID, HYBRID_MODEL_LABEL } from "@orvlet/shared/hybrid-routing";
import type { ModelSelectionView } from "@orvlet/services";
test("model picker exposes one plainly labeled virtual choice through its normal registry path", () => {
  const view = { providers: [{ providerId: "engine", providerName: "Engine", config: {
    api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:0/v1" }, access: {},
  }, models: [{ modelId: HYBRID_MODEL_ID, config: { properties: {} } }] }] } as unknown as ModelSelectionView;
  const groups = buildRegistryModelSelectGroups("orvlet", view);
  const items = groups.flatMap((group) => group.items);
  assert.equal(items.filter((item) => item.name === HYBRID_MODEL_LABEL).length, 1);
  assert.equal(modelDisplayNameFields(HYBRID_MODEL_ID).name, HYBRID_MODEL_LABEL);
});
