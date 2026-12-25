// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Unit tests for Quantization Advisors V3 (row 3274, specs/quantization-advisors-v3.md).
// Run with: pnpm exec tsx --test packages/shared/test/quantAdvisorV3.row3274.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { quantizationBitsPerWeight } from "../src/local-model-fit.js";
import {
  adviseQuantizationV3,
  analyzeAppleSiliconQuantAlignment,
  evaluateMoeOverQuantizationCrossover,
  parseUnslothDynamicMetadata,
} from "../src/quant-advisor-v3.js";

const GIB = 1024 ** 3;

test("parses Unsloth Dynamic V3.1 tokens from UD-IQ1_S through UD-Q6_K_XL and layer-override maps", () => {
  for (const token of ["UD-IQ1_S", "UD-IQ2_XXS", "UD-IQ3_XXS", "UD-IQ4_XS", "UD-Q4_K_XL", "UD-Q6_K_XL"]) {
    const parsed = parseUnslothDynamicMetadata({
      variantName: `Qwen3.8-27B-${token}.gguf`,
      quantization: token,
      card: "Built with Unsloth Dynamic V3.1 quantization.\n--tensor-type token_embd.weight=Q8_0 --tensor-type blk.0.ffn_down.weight=Q6_K",
    });
    assert.ok(parsed, `expected ${token} to parse`);
    assert.equal(parsed.scheme, token);
    assert.equal(parsed.version, "v3.1");
    assert.equal(parsed.badgeLabel, "Dynamic V3.1");
    assert.equal(parsed.hasExplicitOverrideMap, true);
    assert.equal(parsed.layerOverrides.length, 2);
    assert.equal(parsed.layerOverrides[0]?.role, "embedding");
    assert.equal(parsed.layerOverrides[0]?.precision, "Q8_0");
    assert.equal(parsed.layerOverrides[1]?.role, "mlp");
    assert.equal(parsed.layerOverrides[1]?.precision, "Q6_K");
    assert.ok(quantizationBitsPerWeight(token)! > 1.5);
  }

  // Metadata map parsing + resilience against malformed JSON.
  const fromMetadata = parseUnslothDynamicMetadata({
    quantization: "UD-Q4_K_XL",
    metadata: {
      "unsloth.dynamic.version": "3.1",
      "unsloth.layer_overrides": "{not valid json",
      "unsloth.override.output.weight": "Q8_0",
      "unsloth.override.blk.0.ffn_gate_inp.weight": "BF16",
    },
  });
  assert.ok(fromMetadata);
  assert.equal(fromMetadata.version, "v3.1");
  assert.equal(fromMetadata.layerOverrides.length, 2);
  assert.equal(fromMetadata.layerOverrides[1]?.role, "router");
  assert.equal(fromMetadata.layerOverrides[1]?.precision, "BF16");

  // Standard non-UD quant returns null even when the shared repository README mentions Dynamic V3.1.
  assert.equal(
    parseUnslothDynamicMetadata({
      quantization: "Q4_0",
      variantName: "Qwen3-235B-A22B-Q4_0.gguf",
      card: "Unsloth Dynamic V3.1 --tensor-type token_embd.weight=Q8_0",
    }),
    null,
  );
  assert.equal(parseUnslothDynamicMetadata({ quantization: "Q4_K_M", variantName: "model-Q4_K_M.gguf" }), null);
});

test("Apple Silicon bandwidth-alignment hints distinguish Q4_0/Q8_0 uniform blocks from irregular K-quants", () => {
  const q40 = analyzeAppleSiliconQuantAlignment({ quantization: "Q4_0", variantName: "model-Q4_0.gguf" });
  assert.equal(q40?.alignment, "aligned");
  assert.match(q40?.headline ?? "", /uniform 32-weight blocks/iu);

  const q80 = analyzeAppleSiliconQuantAlignment({ quantization: "Q8_0", variantName: "model-Q8_0.gguf" });
  assert.equal(q80?.alignment, "aligned");

  const kQuant = analyzeAppleSiliconQuantAlignment({
    quantization: "Q4_K_M",
    variantName: "model-Q4_K_M.gguf",
    availableVariants: [
      { name: "model-Q4_0.gguf", quantization: "Q4_0" },
      { name: "model-Q4_K_M.gguf", quantization: "Q4_K_M" },
      { name: "model-Q8_0.gguf", quantization: "Q8_0" },
    ],
  });
  assert.equal(kQuant?.alignment, "irregular-superblock");
  assert.deepEqual(kQuant?.alignedAlternatives, ["model-Q4_0.gguf", "model-Q8_0.gguf"]);
  assert.match(kQuant?.detail ?? "", /model-Q4_0\.gguf/);

  // Suppressed on non-Apple hardware and on unquantized F16.
  assert.equal(analyzeAppleSiliconQuantAlignment({ quantization: "Q4_0", isAppleSilicon: false }), null);
  assert.equal(analyzeAppleSiliconQuantAlignment({ quantization: "F16" }), null);
});

test("MoE over-quantization crossover warning fires on <= IQ2/Q2 large MoEs and stays silent on safe/dense/small models", () => {
  const iq1LargeMoe = evaluateMoeOverQuantizationCrossover({
    repositoryId: "unsloth/Qwen3-235B-A22B-GGUF",
    variantName: "Qwen3-235B-A22B-UD-IQ1_S.gguf",
    quantization: "UD-IQ1_S",
    variantBytes: 52 * GIB,
    totalMemoryBytes: 64 * GIB,
  });
  assert.ok(iq1LargeMoe);
  assert.equal(iq1LargeMoe.severity, "high");
  assert.match(iq1LargeMoe.headline, /Over-quantization crossover warning/u);
  assert.match(iq1LargeMoe.detail, /235B MoE/u);
  assert.match(iq1LargeMoe.detail, /27B–35B/u);
  assert.equal(iq1LargeMoe.ramTierGb, 64);

  const q2LargeMoe = evaluateMoeOverQuantizationCrossover({
    repositoryId: "example/DeepSeek-V3-MoE-GGUF",
    architecture: "deepseek_v3",
    parameterCount: 120_000_000_000,
    isMoe: true,
    quantization: "Q2_K",
    variantBytes: 36 * GIB,
    totalMemoryBytes: 48 * GIB,
  });
  assert.ok(q2LargeMoe);
  assert.equal(q2LargeMoe.severity, "warning");

  // Negative controls:
  // 1) Large MoE at Q4_K_M (safe 4-bit) -> no warning.
  assert.equal(
    evaluateMoeOverQuantizationCrossover({
      repositoryId: "unsloth/Qwen3-235B-A22B-GGUF",
      quantization: "Q4_K_M",
      totalMemoryBytes: 192 * GIB,
    }),
    null,
  );
  // 2) Small MoE (< 80B, e.g., 30B-A3B) at IQ2_XS -> no warning.
  assert.equal(
    evaluateMoeOverQuantizationCrossover({
      repositoryId: "unsloth/Qwen3-30B-A3B-GGUF",
      quantization: "IQ2_XS",
      parameterCount: 30_000_000_000,
      totalMemoryBytes: 32 * GIB,
    }),
    null,
  );
  // 3) Dense 70B/90B model (not MoE) at IQ2_XS -> no MoE crossover warning.
  assert.equal(
    evaluateMoeOverQuantizationCrossover({
      repositoryId: "example/Dense-90B-Instruct-GGUF",
      architecture: "llama",
      parameterCount: 90_000_000_000,
      isMoe: false,
      quantization: "IQ2_XS",
    }),
    null,
  );
});

test("adviseQuantizationV3 combines all three deterministic signals cleanly", () => {
  const combined = adviseQuantizationV3({
    repositoryId: "unsloth/Qwen3-235B-A22B-GGUF",
    variantName: "Qwen3-235B-A22B-UD-IQ2_XXS.gguf",
    quantization: "UD-IQ2_XXS",
    variantBytes: 68 * GIB,
    totalMemoryBytes: 96 * GIB,
    card: "Unsloth Dynamic 3.1 quantization with --tensor-type token_embd.weight=Q8_0",
    availableVariants: [{ name: "Qwen3-235B-A22B-Q4_0.gguf", quantization: "Q4_0" }],
  });
  assert.equal(combined.unslothDynamic?.badgeLabel, "Dynamic V3.1");
  assert.equal(combined.appleSiliconAlignment?.alignment, "irregular-superblock");
  assert.equal(combined.moeCrossoverWarning?.severity, "warning");
  assert.equal(combined.effectiveBpw, 2.32);
});
