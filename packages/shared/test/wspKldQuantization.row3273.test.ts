// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Unit tests for Weight-Space Programming KLD mixed-precision quantization search (row 3273).
// Run with: pnpm exec tsx --test packages/shared/test/wspKldQuantization.row3273.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildUniformBaselineRecipe,
  canonicalWspKldReceiptJson,
  computeRecipeAverageBpw,
  effectiveTensorBpw,
  evaluateLogitBatchKld,
  klDivergenceLogits,
  logSoftmax,
  runWspKldQuantizationSearch,
  verifyWspKldRecipeIntegrity,
  WspKldError,
  type WspKldRecipe,
  type WspKldTensorDescriptor,
} from "../src/wsp-kld-quantization.js";

const SAMPLE_TENSORS: readonly WspKldTensorDescriptor[] = [
  { name: "model.embed_tokens.weight", dtype: "BF16", shape: [16, 64], elements: 1024, absMean: 0.12, maxAbs: 1.8, variance: 0.08 },
  { name: "model.layers.0.self_attn.q_proj.weight", dtype: "BF16", shape: [16, 64], elements: 1024, absMean: 0.08, maxAbs: 0.9, variance: 0.04 },
  { name: "model.layers.0.mlp.down_proj.weight", dtype: "BF16", shape: [16, 64], elements: 1024, absMean: 0.1, maxAbs: 1.5, variance: 0.07 },
  { name: "model.layers.0.mlp.up_proj.weight", dtype: "BF16", shape: [16, 64], elements: 1024, absMean: 0.05, maxAbs: 0.15, variance: 0.01 },
  { name: "model.layers.0.mlp.gate_proj.weight", dtype: "BF16", shape: [16, 64], elements: 1024, absMean: 0.05, maxAbs: 0.14, variance: 0.01 },
  { name: "model.norm.weight", dtype: "BF16", shape: [64], elements: 64, absMean: 1.0, maxAbs: 1.05, variance: 0.001 },
];

test("exact KL-divergence is numerically stable, zero for identical logits, and fails closed on non-finite values", () => {
  const ref = [1000.5, 999.2, 998.0, 997.4];
  const shifted = [0.5, -0.8, -2.0, -2.6];
  assert.equal(klDivergenceLogits(ref, ref), 0);
  assert.ok(Math.abs(klDivergenceLogits(ref, shifted)) < 1e-12);
  const logP = logSoftmax(ref);
  const sumP = Array.from(logP).reduce((acc, v) => acc + Math.exp(v), 0);
  assert.ok(Math.abs(sumP - 1) < 1e-12);

  // Hand-verified 2-class Bernoulli KL(p || q): p = softmax([log 3, 0]) = [0.75, 0.25], q = [0.5, 0.5]
  const exact = klDivergenceLogits([Math.log(3), 0], [0, 0]);
  const expected = 0.75 * Math.log(0.75 / 0.5) + 0.25 * Math.log(0.25 / 0.5);
  assert.ok(Math.abs(exact - expected) < 1e-12);

  const batch = evaluateLogitBatchKld([[3, 1, 0], [0, 2, 1]], [[2.8, 1.1, 0.1], [0.5, 1.9, 1.0]]);
  assert.equal(batch.positions, 2);
  assert.equal(batch.top1Agreement, 1);
  assert.ok(batch.kld > 0 && batch.maxPositionKld >= batch.kld);

  assert.throws(() => klDivergenceLogits([1, Number.NaN], [1, 2]), WspKldError);
  assert.throws(() => klDivergenceLogits([1, 2], [1]), WspKldError);
  assert.throws(() => klDivergenceLogits([], []), WspKldError);
});

test("uniform baseline respects target bpw, leaves 1-D norms unquantized, and passes integrity checks", () => {
  const baseline = buildUniformBaselineRecipe(SAMPLE_TENSORS, 4.5);
  assert.equal(baseline.defaultBits, 4);
  assert.equal(baseline.defaultGroupSize, 64);
  assert.ok(Math.abs(baseline.averageBpw - 4.5) < 1e-9);
  const norm = baseline.allocations.find((a) => a.name === "model.norm.weight")!;
  assert.equal(norm.keep, true);
  assert.equal(norm.quantizable, false);
  assert.equal(effectiveTensorBpw({ keep: false, dtype: "BF16", bits: 4, groupSize: 64 }), 4.5);
  assert.equal(computeRecipeAverageBpw(baseline.allocations), baseline.averageBpw);

  const integrity = verifyWspKldRecipeIntegrity(baseline, SAMPLE_TENSORS);
  assert.equal(integrity.ok, true);
  assert.equal(integrity.checkedTensors, SAMPLE_TENSORS.length);
  assert.equal(integrity.quantizedTensors, 5);
  assert.equal(integrity.keptTensors, 1);
});

test("integrity verifier rejects shape mismatches, indivisible group sizes, mutated 1-D norms, and bpw overflow", () => {
  const baseline = buildUniformBaselineRecipe(SAMPLE_TENSORS, 4.5);

  const shapeCorrupted = verifyWspKldRecipeIntegrity(baseline, SAMPLE_TENSORS, {
    "model.embed_tokens.weight": [16, 32],
  });
  assert.equal(shapeCorrupted.ok, false);
  assert.equal(shapeCorrupted.mismatches[0]?.code, "shape-mismatch");

  const normMutated: WspKldRecipe = {
    ...baseline,
    allocations: baseline.allocations.map((a) =>
      a.name === "model.norm.weight" ? { ...a, keep: false, bits: 4, groupSize: 64 } : a,
    ),
  };
  assert.equal(verifyWspKldRecipeIntegrity(normMutated, SAMPLE_TENSORS).ok, false);

  const bpwOverflow: WspKldRecipe = {
    ...baseline,
    allocations: baseline.allocations.map((a) =>
      a.quantizable ? { ...a, bits: 8, effectiveBpw: 8.5 } : a,
    ),
    averageBpw: 8.5,
  };
  const overflowReport = verifyWspKldRecipeIntegrity(bpwOverflow, SAMPLE_TENSORS);
  assert.equal(overflowReport.ok, false);
  assert.ok(overflowReport.mismatches.some((m) => m.code === "bpw-budget-exceeded"));
});

test("bounded WSP-KLD search strictly beats a uniform same-size baseline and respects step cap", async () => {
  const sensitivityWeight: Record<string, number> = {
    "model.embed_tokens.weight": 4.2,
    "model.layers.0.mlp.down_proj.weight": 3.0,
    "model.layers.0.self_attn.q_proj.weight": 1.4,
    "model.layers.0.mlp.up_proj.weight": 0.25,
    "model.layers.0.mlp.gate_proj.weight": 0.2,
  };
  const refRows = [
    [3.2, 1.4, 0.2, -0.5, -1.1, 0.8],
    [0.1, 2.9, 1.1, -0.4, 0.3, -0.8],
    [-0.2, 0.4, 3.1, 1.0, -0.9, 0.2],
  ];

  const output = await runWspKldQuantizationSearch({
    tensors: SAMPLE_TENSORS,
    targetBpw: 4.5,
    stepCap: 10,
    calibrationSet: "text-code-mixed",
    rebalanceEnabled: true,
    evaluator(recipe) {
      let noise = 0;
      for (const alloc of recipe.allocations) {
        if (alloc.keep || !alloc.bits) continue;
        const w = sensitivityWeight[alloc.name] ?? 0.5;
        const bitNoise = 1 / Math.pow(2, alloc.bits - 1);
        const clipGain = alloc.name.includes("embed_tokens") && alloc.rebalanceScale < 0.96 ? 0.82 : 1.0;
        noise += w * bitNoise * clipGain;
      }
      const candRows = refRows.map((row, r) =>
        row.map((val, c) => val + ((c + r) % 2 === 0 ? -noise : noise) * 0.35),
      );
      return { referenceLogits: refRows, candidateLogits: candRows };
    },
  });

  assert.equal(output.beatUniformBaseline, true);
  assert.ok(output.best.kld < output.baseline.kld);
  assert.ok(output.best.averageBpw <= 4.52);
  assert.ok(output.stepsExecuted <= 10 && output.stepsExecuted > 0);
  assert.ok(output.acceptedSteps >= 1);
  assert.equal(output.integrity.ok, true);

  // Monotonicity check: bestKldAfter never increases across history entries.
  for (let i = 1; i < output.history.length; i += 1) {
    assert.ok(output.history[i]!.bestKldAfter <= output.history[i - 1]!.bestKldAfter + 1e-12);
  }
});

test("search strictly rejects non-improving candidates and shape-corrupting mutations", async () => {
  const ref = [[2.5, 0.5, -0.5, -1.0]];
  let callIndex = 0;
  const output = await runWspKldQuantizationSearch({
    tensors: SAMPLE_TENSORS,
    targetBpw: 4.5,
    stepCap: 4,
    calibrationSet: "code-heavy",
    evaluator() {
      callIndex += 1;
      if (callIndex === 1) return { referenceLogits: ref, candidateLogits: [[2.1, 0.6, -0.3, -0.9]] };
      if (callIndex === 2) {
        // Attempt shape corruption on a candidate step with suspiciously tiny KLD.
        return {
          referenceLogits: ref,
          candidateLogits: ref,
          reportedShapes: { "model.embed_tokens.weight": [999, 64] },
        };
      }
      // Worse KLD than baseline.
      return { referenceLogits: ref, candidateLogits: [[1.2, 1.0, 0.1, -0.2]] };
    },
  });

  assert.equal(output.beatUniformBaseline, false);
  assert.equal(output.acceptedSteps, 0);
  assert.equal(output.best.kld, output.baseline.kld);
  assert.ok(output.history.some((step) => !step.accepted && step.reason.includes("shape/metadata")));
  assert.ok(output.history.some((step) => !step.accepted && step.reason.includes("no strict KLD improvement")));
  assert.equal(typeof canonicalWspKldReceiptJson({} as never), "string");
});
