// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm --filter @orvlet/ui exec tsx --test test/gemma4StudioRecipes.row3414-3415.test.tsx
// Rows #3414 & #3415: verifies `gemma4-studio-recipes.ts` wired into Studio recipes (`resolveGemma4StudioPlan`)
// and `StudioFineTuneStepOne` UI surface.
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { resolveGemma4StudioPlan } from "../src/studio/studioRecipes.js";
import { StudioFineTuneStepOne } from "../src/studio/StudioFineTuneStepOne.js";

test("Row 3414 & 3415: resolveGemma4StudioPlan routes MoE 26B-A4B, E4B PLE, CPT, ChatML, reserved-slot, ld_alpha DPO, and low-RAM refusal", () => {
  assert.equal(resolveGemma4StudioPlan({ modelId: "mlx-community/Qwen3-0.6B-4bit", method: "sft" }), null);

  const moe = resolveGemma4StudioPlan({
    modelId: "mlx-community/gemma-4-26b-a4b-4bit",
    method: "sft",
    appleSiliconRamGb: 64,
  });
  assert.ok(moe && moe.ok);
  assert.equal(moe.recipe, "moe-frozen-router-3d-lora");
  assert.equal(moe.routerFrozen, true);
  assert.equal(moe.config?.freezeRouter, true);
  assert.ok(moe.config?.trainableTargets?.includes("experts.gate_up_proj"));
  assert.ok(moe.config?.trainableTargets?.includes("experts.down_proj"));
  assert.ok(moe.config?.trainableTargets?.includes("shared_expert"));

  const lowRam = resolveGemma4StudioPlan({
    modelId: "mlx-community/gemma-4-26b-a4b-4bit",
    method: "sft",
    appleSiliconRamGb: 16,
  });
  assert.ok(lowRam && !lowRam.ok);
  assert.match(lowRam.reason ?? "", /36 GB/u);

  const e4bPle = resolveGemma4StudioPlan({
    modelId: "mlx-community/gemma-4-e4b-it",
    method: "sft",
    appleSiliconRamGb: 32,
  });
  assert.ok(e4bPle && e4bPle.ok);
  assert.equal(e4bPle.pleFrozen, true);
  assert.equal(e4bPle.config?.freezePerLayerEmbeddings, true);

  const cptItRefused = resolveGemma4StudioPlan({
    modelId: "mlx-community/gemma-4-e4b-it",
    method: "sft",
    objective: "cpt",
    appleSiliconRamGb: 32,
  });
  assert.ok(cptItRefused && !cptItRefused.ok);
  assert.match(cptItRefused.reason ?? "", /base checkpoint/iu);

  const cptBase = resolveGemma4StudioPlan({
    modelId: "mlx-community/gemma-4-e4b",
    method: "sft",
    objective: "cpt",
    appleSiliconRamGb: 32,
  });
  assert.ok(cptBase && cptBase.ok);
  assert.equal(cptBase.recipe, "base-cpt-packed");
  assert.equal(cptBase.config?.cpt?.replayRatio, 0.08);

  const slots = resolveGemma4StudioPlan({
    modelId: "mlx-community/gemma-4-e4b",
    method: "sft",
    objective: "unused-tokens",
    appleSiliconRamGb: 32,
    reservedSlotTokens: ["<|policy_ok|>"],
  });
  assert.ok(slots && slots.ok);
  assert.equal(slots.recipe, "reserved-slot-tokens");
  assert.equal(slots.config?.reservedSlots?.resizeTokenEmbeddings, false);
  assert.equal(slots.config?.reservedSlots?.vocabSize, 262_144);

  const chatml = resolveGemma4StudioPlan({
    modelId: "mlx-community/gemma-4-e4b-it",
    method: "sft",
    objective: "custom-chatml",
    appleSiliconRamGb: 32,
  });
  assert.ok(chatml && chatml.ok);
  assert.equal(chatml.recipe, "custom-chatml-sft");
  assert.equal(chatml.config?.customChatMl?.multiTokenStopHookRegistered, true);

  const dpo = resolveGemma4StudioPlan({
    modelId: "mlx-community/gemma-4-e4b-it",
    method: "dpo",
    appleSiliconRamGb: 32,
  });
  assert.ok(dpo && dpo.ok);
  assert.equal(dpo.recipe, "ld-dpo");
  assert.equal(dpo.recommendedLdAlpha, 0.1);
  assert.equal(dpo.config?.ldAlpha, 0.1);
});

test("Row 3414 & 3415: StudioFineTuneStepOne renders Gemma 4 recipe routing panel and ld_alpha=0.1 DPO toggle", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost/" });
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  (globalThis as unknown as { window: Window }).window = dom.window as unknown as Window;
  (globalThis as unknown as { document: Document }).document = dom.window.document;
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    const plan = resolveGemma4StudioPlan({
      modelId: "mlx-community/gemma-4-26b-a4b-it",
      method: "dpo",
      appleSiliconRamGb: 64,
    });
    let ldAlphaToggled = true;
    await act(async () => {
      root.render(
        React.createElement(StudioFineTuneStepOne, {
          goal: "Refine tool calling",
          onGoal: () => undefined,
          model: "mlx-community/gemma-4-26b-a4b-it",
          onModel: () => undefined,
          trainable: [],
          pythonReady: true,
          onOpenModels: () => undefined,
          dataset: "/tmp/prefs.jsonl",
          onChooseData: () => undefined,
          method: "dpo",
          onMethod: () => undefined,
          gemma4Plan: plan,
          gemma4Objective: "auto",
          onGemma4Objective: () => undefined,
          dpoLdAlphaEnabled: ldAlphaToggled,
          onDpoLdAlphaEnabled: (v: boolean) => { ldAlphaToggled = v; },
          presetId: "quick",
          onPreset: () => undefined,
          fineTuneType: "lora",
          onFineTuneType: () => undefined,
          iterationsRaw: "100",
          onIterationsRaw: () => undefined,
          rankRaw: "8",
          onRankRaw: () => undefined,
          lrRaw: "0.0001",
          onLrRaw: () => undefined,
          effectiveIterations: 100,
          effectiveRank: 8,
          busy: false,
          disabledReason: null,
          onCheckFit: () => undefined,
        }),
      );
    });
    const panel = dom.window.document.querySelector('[data-testid="studio-gemma4-recipe-panel"]');
    assert.ok(panel, "renders Gemma 4 recipe panel");
    assert.equal(panel.getAttribute("data-gemma4-ok"), "true");
    assert.equal(panel.getAttribute("data-gemma4-recipe"), "ld-dpo");
    assert.match(panel.textContent ?? "", /router frozen/u);
    const ldToggle = dom.window.document.querySelector('[data-testid="studio-dpo-ld-alpha"] input') as HTMLInputElement | null;
    assert.ok(ldToggle && ldToggle.checked === true, "renders ld_alpha=0.1 DPO checkbox enabled");
  } finally {
    await act(async () => root.unmount());
    (globalThis as unknown as { window: Window }).window = prevWindow;
    (globalThis as unknown as { document: Document }).document = prevDocument;
  }
});
