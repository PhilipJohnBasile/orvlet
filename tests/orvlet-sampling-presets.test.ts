import assert from "node:assert/strict";
import test from "node:test";
import { orvletEnginePresetSchema } from "../packages/shared/src/orvlet-engine-runtime.ts";
import { emptyPresetForm, formToPreset, presetToForm, describePreset } from "../packages/ui/src/settings/local-models/engineRuntimeShared.ts";

test("sampling preset fields round-trip and explicit empty containers survive", () => {
  for (const controls of [{ logitBias: { "42": -100 }, bannedStrings: ["word", "\n"] }, { logitBias: {}, bannedStrings: [] }]) {
    const preset = orvletEnginePresetSchema.parse({ model: "model", alias: "writing", ...controls });
    const converted = formToPreset(presetToForm(preset));
    assert.ok("preset" in converted);
    assert.deepEqual(converted.preset.logitBias, controls.logitBias);
    assert.deepEqual(converted.preset.bannedStrings, controls.bannedStrings);
    assert.match(describePreset(preset), /token biases.*banned strings/u);
  }
  const empty = formToPreset(emptyPresetForm("model"));
  assert.ok("preset" in empty);
  assert.equal(empty.preset.logitBias, undefined);
  assert.equal(empty.preset.bannedStrings, undefined);
});

test("sampling presets reject malformed JSON, token ids, bounds and UTF-8 lengths", () => {
  for (const logitBias of [{ "01": 1 }, { "2147483648": 1 }, { "2": 101 }, { "2": true }]) {
    assert.equal(orvletEnginePresetSchema.safeParse({ model: "m", logitBias }).success, false);
  }
  for (const bannedStrings of [[""], ["\0"], ["é".repeat(129)], Array(33).fill("x")]) {
    assert.equal(orvletEnginePresetSchema.safeParse({ model: "m", bannedStrings }).success, false);
  }
  assert.ok("error" in formToPreset({ ...emptyPresetForm("m"), logitBias: "{broken" }));
  assert.ok("error" in formToPreset({ ...emptyPresetForm("m"), bannedStrings: '"not an array"' }));
});
