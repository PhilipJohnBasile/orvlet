import assert from "node:assert/strict";
import test from "node:test";
import {
  describePreset,
  emptyPresetForm,
  formToPreset,
  presetToForm,
} from "../src/settings/local-models/engineRuntimeShared.js";
import { batchInvariantCostText } from "../src/settings/model-library/engineMonitorShared.js";

test("editing another preset field preserves existing presence and frequency penalties", () => {
  const preset = { model: "local/example", presencePenalty: -0.5, frequencyPenalty: 1.25 };
  const form = { ...presetToForm(preset), alias: "coding" };
  const result = formToPreset(form);
  assert.ok("preset" in result, JSON.stringify(result));
  if (!("preset" in result)) return;
  assert.equal(result.preset.presencePenalty, -0.5);
  assert.equal(result.preset.frequencyPenalty, 1.25);
  assert.equal(presetToForm(result.preset).presencePenalty, "-0.5");
  assert.equal(presetToForm(result.preset).frequencyPenalty, "1.25");
  assert.match(describePreset(result.preset), /presence penalty -0.5/u);
  assert.match(describePreset(result.preset), /frequency penalty 1.25/u);
});

test("preset penalties distinguish blank defaults and explicit zero and reject invalid values", () => {
  const defaults = emptyPresetForm("local/example");
  const zero = formToPreset({ ...defaults, presencePenalty: "0", frequencyPenalty: "0" });
  assert.ok("preset" in zero, JSON.stringify(zero));
  if (!("preset" in zero)) return;
  assert.equal(zero.preset.presencePenalty, 0);
  assert.equal(zero.preset.frequencyPenalty, 0);
  const blank = formToPreset(defaults);
  assert.ok("preset" in blank);
  if (!("preset" in blank)) return;
  assert.equal(blank.preset.presencePenalty, undefined);
  assert.equal(blank.preset.frequencyPenalty, undefined);
  for (const key of ["presencePenalty", "frequencyPenalty"] as const) {
    for (const value of ["-2.01", "2.01", "NaN", "Infinity", "many"]) {
      assert.ok("error" in formToPreset({ ...defaults, [key]: value }), `${key}=${value}`);
    }
    for (const value of ["-2", "2"]) {
      assert.ok("preset" in formToPreset({ ...defaults, [key]: value }), `${key}=${value}`);
    }
  }
});

test("row 1691 batch-invariant preset toggle and monitor throughput cost text round-trip", () => {
  const defaults = emptyPresetForm("mlx-community/Qwen3-0.6B-4bit");
  assert.equal(defaults.batchInvariant, false);
  const enabled = formToPreset({ ...defaults, batchInvariant: true });
  assert.ok("preset" in enabled);
  if (!("preset" in enabled)) return;
  assert.equal(enabled.preset.batchInvariant, true);
  assert.equal(presetToForm(enabled.preset).batchInvariant, true);
  assert.match(describePreset(enabled.preset), /batch-invariant/u);

  assert.equal(batchInvariantCostText([], false), null);
  assert.equal(batchInvariantCostText([], true), "Batch-invariant results active");
  const text = batchInvariantCostText([
    {
      id: "r1",
      timestamp: 1,
      method: "POST",
      route: "/v1/chat/completions",
      status: 200,
      outcome: "completed",
      durationMs: 1000,
      promptTokens: 32,
      cachedPromptTokens: 0,
      outputTokens: 32,
      generationTokensPerSecond: 40,
      batchInvariant: true,
    },
    {
      id: "r2",
      timestamp: 2,
      method: "POST",
      route: "/v1/chat/completions",
      status: 200,
      outcome: "completed",
      durationMs: 800,
      promptTokens: 32,
      cachedPromptTokens: 0,
      outputTokens: 32,
      generationTokensPerSecond: 50,
      batchInvariant: false,
    },
  ]);
  assert.match(text ?? "", /Batch-invariant: 40\.0 tok\/s vs 50\.0 tok\/s ordinary \(-20%\)/u);
});
