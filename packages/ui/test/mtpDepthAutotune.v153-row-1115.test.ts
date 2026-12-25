import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletEnginePreset } from "@orvlet/shared/orvlet-engine-runtime";
import { saveMtpDepthWinner, type MtpTunablePreset } from "../src/settings/local-models/mtpDepthAutotune.js";

const preset = (value: Partial<MtpTunablePreset> & Pick<OrvletEnginePreset, "model">): MtpTunablePreset => ({
  ...value,
});

test("saves the winning depth only to the matching preset and preserves every other field", () => {
  const original = [
    preset({ model: "target", alias: "fast", temperature: 0.2, mtpDepth: 1 }),
    preset({ model: "target", temperature: 0.7 }),
    preset({ model: "other", alias: "fast", mtpDepth: 2 }),
  ];

  const result = saveMtpDepthWinner(original, "target", "fast", 3);

  assert.equal(result.changed, true);
  assert.deepEqual(result.presets, [
    { model: "target", alias: "fast", temperature: 0.2, mtpDepth: 3 },
    original[1],
    original[2],
  ]);
});

test("creates a model preset only when an MTP depth wins", () => {
  const result = saveMtpDepthWinner([], "target", undefined, 1);
  assert.equal(result.changed, true);
  assert.deepEqual(result.presets, [{ model: "target", mtpDepth: 1 }]);

  const plain = saveMtpDepthWinner([], "target", undefined, null);
  assert.equal(plain.changed, false);
  assert.deepEqual(plain.presets, []);
});

test("plain decoding removes only the selected preset's saved depth", () => {
  const original = [
    preset({ model: "target", mtpDepth: 2, contextTokens: 8192 }),
    preset({ model: "other", mtpDepth: 3 }),
  ];

  const result = saveMtpDepthWinner(original, "target", undefined, null);

  assert.equal(result.changed, true);
  assert.deepEqual(result.presets, [{ model: "target", contextTokens: 8192 }, original[1]]);
});

test("leaves an already matching preset list untouched", () => {
  const original = [preset({ model: "target", mtpDepth: 2 })];
  const result = saveMtpDepthWinner(original, "target", undefined, 2);
  assert.equal(result.changed, false);
  assert.deepEqual(result.presets, original);
});

test("rejects invalid winner depths and ambiguous presets", () => {
  assert.throws(() => saveMtpDepthWinner([], "target", undefined, 4), /outside the supported range/u);
  assert.throws(() => saveMtpDepthWinner([], " ", undefined, 1), /id is empty/u);
  assert.throws(
    () => saveMtpDepthWinner([preset({ model: "target" }), preset({ model: "target" })], "target", undefined, 1),
    /more than one matching/u,
  );
});
