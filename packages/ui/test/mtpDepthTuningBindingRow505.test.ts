// Row 505: a tuned MTP depth is saved with the Mac and model files it was measured on, its receipt
// reports correctness against ordinary decoding, and only a correct depth can be recommended.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { orvletEngineMtpPresetWinnerRequestSchema, saveMtpDepthWinner } from "@orvlet/shared/orvlet-engine";
import { orvletEngineMtpTuneReceiptSchema, orvletEnginePresetsSchema } from "@orvlet/shared/orvlet-engine-runtime";
import {
  MtplxDepthAutotuneDetails,
  mtpDepthCorrectnessLabel,
  type MtpDepthAutotuneResult,
} from "../src/settings/local-models/MtplxDepthAutotuneDialog.js";

const identity = "0f".repeat(32);
const binding = (depth: number | null) => ({ device: "Apple M5 Max / 137438953472", modelIdentity: identity, depth,
  measuredAt: "2026-10-06T23:00:00Z" });

test("Apply writes the depth and its binding together and replaces an older binding", () => {
  const first = saveMtpDepthWinner([{ model: "target", temperature: 0.2 }], "target", undefined, 2, binding(2));
  assert.equal(first.changed, true);
  assert.deepEqual(first.presets, [{ model: "target", temperature: 0.2, mtpDepth: 2, mtpTuning: binding(2) }]);
  assert.equal(orvletEnginePresetsSchema.safeParse(first.presets).success, true);

  const again = saveMtpDepthWinner(first.presets, "target", undefined, 2, binding(2));
  assert.equal(again.changed, false, "the same depth measured on the same Mac and files is unchanged");

  const otherMac = { ...binding(2), device: "Apple M4 Pro / 51539607552" };
  const moved = saveMtpDepthWinner(first.presets, "target", undefined, 2, otherMac);
  assert.equal(moved.changed, true, "a new measurement replaces the old binding");
  assert.equal(moved.presets[0]!.mtpTuning?.device, "Apple M4 Pro / 51539607552");

  const plain = saveMtpDepthWinner(first.presets, "target", undefined, null, binding(null));
  assert.deepEqual(plain.presets, [{ model: "target", temperature: 0.2, mtpTuning: binding(null) }],
    "a plain-decoding winner removes the depth and records that it was measured");
  assert.equal(orvletEnginePresetsSchema.safeParse(plain.presets).success, true);

  const handSet = saveMtpDepthWinner(first.presets, "target", undefined, 3);
  assert.deepEqual(handSet.presets, [{ model: "target", temperature: 0.2, mtpDepth: 3 }],
    "a depth without a binding drops the binding of another depth");
  assert.throws(() => saveMtpDepthWinner([], "target", undefined, 1, binding(2)), /different depth/u);
  assert.equal(orvletEngineMtpPresetWinnerRequestSchema.safeParse({ operationId: "00000000-0000-4000-8000-000000000001",
    model: "target", bestDepth: 1, expectedPreset: null, tuning: binding(2) }).success, false);
});

const sample = (rate: number, matchesBaseline: boolean) =>
  ({ outputTokens: 64, generationTokensPerSecond: rate, durationMs: 1000, promptTokens: 128, matchesBaseline });
const verification = { roundCount: 10, draftTokenCount: 20, acceptedDraftTokenCount: 12, rejectedDraftTokenCount: 8,
  targetModelCallCount: 40, draftModelCallCount: 10, targetVerifiedTokenCount: 30, emittedTokenCount: 64 };
const receipt = (bestDepth: number | null) => ({
  object: "orvlet.mtp-depth-autotune", version: "test", createdAt: "2026-10-06T23:00:00Z",
  model: "unsloth/Qwen3.5-4B-MTP-GGUF/Qwen3.5-4B-UD-Q4_K_XL.gguf", loadedAt: 1,
  machine: { chip: "Apple M5 Max", memoryBytes: 137_438_953_472, osVersion: "27.0" },
  settings: { promptTokens: 128, maxTokens: 64, runs: 2 },
  candidates: [
    { depth: null, samples: [sample(40, true), sample(42, true)], medianGenerationTokensPerSecond: 41, outputMatchesBaseline: true },
    { depth: 1, samples: [{ ...sample(50, true), verification }, { ...sample(52, true), verification }],
      medianGenerationTokensPerSecond: 51, outputMatchesBaseline: true },
    { depth: 2, samples: [{ ...sample(60, true), verification }, { ...sample(62, false), verification }],
      medianGenerationTokensPerSecond: 61, outputMatchesBaseline: false },
  ],
  bestDepth,
  device: "Apple M5 Max / 137438953472", modelIdentity: identity, format: "gguf",
});

test("the receipt schema only accepts the fastest depth whose output matched ordinary decoding", () => {
  assert.equal(orvletEngineMtpTuneReceiptSchema.safeParse(receipt(1)).success, true);
  assert.equal(orvletEngineMtpTuneReceiptSchema.safeParse(receipt(2)).success, false,
    "the fastest depth differed once and cannot be the winner");
  const inconsistent = receipt(1);
  inconsistent.candidates[2]!.outputMatchesBaseline = true;
  assert.equal(orvletEngineMtpTuneReceiptSchema.safeParse(inconsistent).success, false,
    "a correctness summary must agree with its samples");
});

test("the result dialog shows each candidate's correctness", () => {
  const result = { ...receipt(1), engineGeneration: 1 } as unknown as MtpDepthAutotuneResult;
  assert.equal(mtpDepthCorrectnessLabel(result.candidates[0]!), "Reference");
  assert.equal(mtpDepthCorrectnessLabel(result.candidates[1]!), "Matches plain decoding");
  assert.equal(mtpDepthCorrectnessLabel(result.candidates[2]!), "Differs from plain decoding");
  assert.equal(mtpDepthCorrectnessLabel({ depth: 1 }), "Not compared");
  const html = renderToStaticMarkup(createElement(MtplxDepthAutotuneDetails, { result }));
  assert.match(html, /Recommended: MTP depth 1/u);
  assert.match(html, /Differs from plain decoding/u);
  assert.match(html, /on another Mac or after the model changes, the Engine uses plain decoding/u);
});
