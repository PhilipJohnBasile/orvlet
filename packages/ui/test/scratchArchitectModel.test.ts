// Run: pnpm exec tsx --test packages/ui/test/scratchArchitectModel.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { pretrainingExperimentDraftSchema } from "@orvlet/shared/train-and-export";
import {
  computeLrAtStep,
  computeTinyGptParams,
  estimateTinyGptMemory,
  lrSchedulePoints,
  matchScratchPreset,
  nearestValidHeadCount,
  recommendedCheckpointEvery,
  recommendedEvalEvery,
  SCRATCH_PRESETS,
  validHeadCounts,
} from "../src/studio/scratchArchitectModel.ts";

test("Nano preset matches exact verified TinyGPT worker parameter count (131,392)", () => {
  const nano = SCRATCH_PRESETS.find((preset) => preset.id === "nano")!;
  const breakdown = computeTinyGptParams(nano.config);
  assert.equal(breakdown.total, 131_392);
  assert.equal(breakdown.embeddings, (384 + 128) * 64);
  assert.equal(breakdown.attention, 4 * 2 * 64 * 64);
  assert.equal(breakdown.feedForward, 2 * 2 * 64 * 256);
  assert.equal(breakdown.norms, (2 * 2 + 1) * 64);
  assert.equal(breakdown.headDim, 16);
});

test("all four scratch presets match schema bounds and divide dModel by heads evenly", () => {
  const expectedTotals = {
    nano: 131_392,
    micro: 951_424,
    small: 5_377_280,
    "studio-max": 27_795_968,
  } as const;
  for (const preset of SCRATCH_PRESETS) {
    assert.equal(computeTinyGptParams(preset.config).total, expectedTotals[preset.id]);
    assert.equal(matchScratchPreset(preset.config), preset.id);
    const parsed = pretrainingExperimentDraftSchema.safeParse({
      name: `preset-${preset.id}`,
      license: { spdxId: "CC0-1.0", attribution: "", source: "" },
      corpus: { mode: "auto", path: "/tmp/corpus.jsonl" },
      route: { kind: "local" },
      seed: 1564,
      tokenizer: { vocabSize: preset.config.vocabSize },
      model: {
        contextLength: preset.config.contextLength,
        dModel: preset.config.dModel,
        layers: preset.config.layers,
        heads: preset.config.heads,
        feedForward: preset.config.feedForward,
      },
      training: {
        steps: preset.defaultSteps,
        batchSize: preset.defaultBatchSize,
        learningRate: preset.defaultLearningRate,
        warmupSteps: Math.min(30, preset.defaultSteps),
        weightDecay: 0.01,
        gradientClip: 1,
        evalEvery: recommendedEvalEvery(preset.defaultSteps),
        checkpointEvery: recommendedCheckpointEvery(preset.defaultSteps),
        device: "gpu",
      },
      domain: { kind: "none", samples: 16, temperature: 0.8, maxNewTokens: 128 },
    });
    assert.equal(parsed.success, true, `preset ${preset.id} must validate against pretrainingExperimentDraftSchema`);
  }
});

test("validHeadCounts and nearestValidHeadCount guarantee divisibility", () => {
  assert.deepEqual(validHeadCounts(64), [1, 2, 4, 8, 16]);
  assert.deepEqual(validHeadCounts(48), [1, 2, 3, 4, 6, 8, 12, 16]);
  assert.equal(nearestValidHeadCount(48, 8), 8);
  assert.equal(nearestValidHeadCount(30, 8), 6);
  assert.equal(30 % nearestValidHeadCount(30, 8), 0);
});

test("memory estimate and LR schedule follow fp32 AdamW and warmup-cosine math", () => {
  const nano = SCRATCH_PRESETS[0]!;
  const mem = estimateTinyGptMemory(nano.config, { steps: 400, batchSize: 16 });
  assert.equal(mem.weightsBytes, 131_392 * 4);
  assert.equal(mem.staticTrainingBytes, 131_392 * 16);
  assert.equal(mem.checkpointDiskBytes, 131_392 * 12);
  assert.equal(mem.tokensSeen, 400 * 16 * 128);
  assert.ok(mem.estimatedPeakTrainingBytes > mem.staticTrainingBytes);

  const lrPeak = 0.003;
  assert.ok(computeLrAtStep(0, 400, 30, lrPeak) < lrPeak);
  assert.ok(Math.abs(computeLrAtStep(30, 400, 30, lrPeak) - lrPeak) < 1e-6);
  assert.ok(Math.abs(computeLrAtStep(400, 400, 30, lrPeak) - lrPeak * 0.1) < 1e-6);
  assert.equal(lrSchedulePoints(400, 30, lrPeak, 24).length, 24);
  assert.ok(recommendedEvalEvery(40) < 40, "evalEvery must produce multiple validation points");
  assert.equal(recommendedEvalEvery(10), 1);
});
