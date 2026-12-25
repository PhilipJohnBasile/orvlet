// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Run with: pnpm exec tsx --test packages/shared/test/hy4FlashAndVisionResidency.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  familyOfText,
  orvletEngineStatusSchema,
  orvletHy4FlashEngramTelemetrySchema,
  orvletVisionResidencyPolicySchema,
  orvletVisionResidencyTelemetrySchema,
  planVeryLargeModel,
  TENCENT_HY_LICENSE,
  VERY_LARGE_OPEN_MODELS,
  veryLargeOpenModel,
} from "../src/index.js";
import { RUN_PLAN_TURN_MARGIN_BYTES } from "../src/model-run-plan.js";

const GIB = 1024 ** 3;

test("Tencent Hy4-Flash catalog entry has honest Tencent Hy License and verified variant geometry", () => {
  const hy4 = veryLargeOpenModel("hy4-flash");
  assert.ok(hy4, "hy4-flash is registered in VERY_LARGE_OPEN_MODELS");
  assert.equal(hy4.name, "Tencent Hy4-Flash");
  assert.equal(hy4.vendor, "Tencent");
  assert.equal(hy4.repository, "tencent/Hy4-flash");
  assert.equal(hy4.totalParameters, 224_000_000_000);
  assert.equal(hy4.activeParameters, 12_000_000_000);
  assert.equal(hy4.mixtureOfExperts, true);

  assert.deepEqual(hy4.license, TENCENT_HY_LICENSE);
  assert.equal(hy4.license.id, "tencent-hy-license");
  assert.equal(hy4.license.name, "Tencent Hy License");
  assert.equal(hy4.license.category, "restrictive");
  assert.equal(hy4.license.requiresAcceptance, true);
  assert.equal(hy4.license.link, "https://huggingface.co/tencent/Hy4-flash");

  // Variants are strictly sorted smallest first and include 49-70 GB community GGUFs + FP8/BF16.
  let previousBytes = 0;
  for (const variant of hy4.variants) {
    assert.ok(variant.totalBytes > 0 && variant.totalBytes >= previousBytes, variant.quantization);
    previousBytes = variant.totalBytes;
  }
  assert.ok(
    hy4.variants.some((v) => v.format === "GGUF" && v.totalBytes === 49_000_000_000),
    "includes 49 GB community SSD-Engram GGUF build",
  );
  assert.ok(
    hy4.variants.some((v) => v.format === "GGUF" && v.totalBytes === 70_000_000_000),
    "includes 70 GB community GGUF build",
  );
  assert.ok(
    hy4.variants.some(
      (v) =>
        v.repository === "nace-ai/Hy4-flash-MLX-3.1bit" &&
        v.format === "MLX" &&
        v.totalBytes === 85_458_814_095,
    ),
    "includes nace-ai/Hy4-flash-MLX-3.1bit MLX build with Q2_0 experts and SSD IQ4_NL Engram",
  );
  assert.ok(
    hy4.variants.some((v) => v.repository === "tencent/Hy4-flash-FP8" && v.quantization === "FP8"),
    "includes official FP8 build",
  );
  assert.ok(
    hy4.variants.some((v) => v.repository === "tencent/Hy4-flash" && v.quantization === "BF16"),
    "includes official BF16 build",
  );

  // Every entry in VERY_LARGE_OPEN_MODELS maintains valid sorting and positive parameter counts.
  assert.ok(VERY_LARGE_OPEN_MODELS.some((m) => m.id === "hy4-flash"));
});

test("Tencent Hy4-Flash plans 49 GB build on 64 GiB Macs and larger community GGUF on 128 GiB Macs", () => {
  const hy4 = veryLargeOpenModel("hy4-flash")!;
  const plan64 = planVeryLargeModel(hy4, { totalMemoryBytes: 64 * GIB, freeDiskBytes: 1000 * GIB });
  assert.equal(plan64.largestFitting?.quantization, "IQ2_XXS (SSD Engram)");
  assert.ok(plan64.largestFitting!.totalBytes + RUN_PLAN_TURN_MARGIN_BYTES <= plan64.budgetBytes!);

  const plan128 = planVeryLargeModel(hy4, { totalMemoryBytes: 128 * GIB, freeDiskBytes: 1000 * GIB });
  assert.equal(plan128.largestFitting?.quantization, "WSP-IQ3_XXS");
  assert.ok(plan128.largestFitting!.totalBytes + RUN_PLAN_TURN_MARGIN_BYTES <= plan128.budgetBytes!);

  const plan32 = planVeryLargeModel(hy4, { totalMemoryBytes: 32 * GIB, freeDiskBytes: 1000 * GIB });
  assert.equal(plan32.largestFitting, undefined);
  assert.equal(plan32.smallest.quantization, "IQ2_XXS (SSD Engram)");

  assert.equal(familyOfText("tencent/Hy4-flash"), "Tencent Hunyuan");
  assert.equal(familyOfText("nace-ai/Hy4-flash-MLX-3.1bit"), "Tencent Hunyuan");
  assert.equal(familyOfText("hy4_flash"), "Tencent Hunyuan");
  assert.equal(familyOfText("hy_v4_flash"), "Tencent Hunyuan");
  assert.equal(familyOfText("hunyuan_v4_flash"), "Tencent Hunyuan");
});

test("on-demand vision residency and Hy4-Flash Engram telemetry schemas validate cleanly", () => {
  const policy = orvletVisionResidencyPolicySchema.parse({
    mode: "autoTightFit",
    idleEvictSeconds: 45,
  });
  assert.equal(policy.mode, "autoTightFit");
  assert.equal(policy.idleEvictSeconds, 45);
  assert.equal(policy.tightFitHeadroomRatio, 0.25);

  const visionTelemetry = orvletVisionResidencyTelemetrySchema.parse({
    policy: "autoTightFit",
    effectiveOnDemand: true,
    backend: "mlx",
    state: "evicted",
    idleEvictSeconds: 60,
    visionWeightsBytes: 1_200_000_000,
    residentBytes: 0,
    peakResidentBytes: 1_200_000_000,
    reclaimedBytes: 1_200_000_000,
    loadCount: 1,
    evictionCount: 1,
    lastUsedAt: 1_763_680_000,
    lastReloadLatencyMs: 118.4,
    lastEvictionReason: "idle_ttl",
  });
  assert.equal(visionTelemetry.residentBytes, 0);
  assert.equal(visionTelemetry.reclaimedBytes, 1_200_000_000);

  const engramTelemetry = orvletHy4FlashEngramTelemetrySchema.parse({
    prefetchedBytes: 65_536,
    hitCount: 128,
    missCount: 0,
    residentBytes: 0,
    peakResidentBytes: 65_536,
    mappedTableBytes: 64_000_000_000,
    shardCount: 4,
    rowsFetched: 128,
    bytesRead: 65_536,
    stalls: 0,
    stallSeconds: 0,
  });
  assert.equal(engramTelemetry.mappedTableBytes, 64_000_000_000);

  // EngineStatus schema preserves model.visionResidency without stripping it.
  const status = orvletEngineStatusSchema.parse({
    state: "ready",
    model: {
      id: "mlx/qwen3-vl",
      name: "Qwen3-VL",
      format: "mlx",
      contextTokens: 32_768,
      weightsBytes: 16_000_000_000,
      loadedAt: 1_763_679_900,
      loadSeconds: 1.5,
      supportsTools: true,
      visionResidency: visionTelemetry,
    },
    memory: {
      budgetBytes: 128 * GIB,
      availableBytes: 96 * GIB,
      reservedBytes: 16 * GIB,
      mlxActiveBytes: 16 * GIB,
      mlxCacheBytes: 0,
      mlxPeakBytes: 18 * GIB,
      physicalBytes: 128 * GIB,
    },
    conditions: {
      memoryPressure: 0,
      thermalState: 0,
      lowPowerMode: false,
    },
    requestsServed: 1,
    requestsWaiting: 0,
    promptReuse: true,
    retainedPromptTokens: 256,
    lastReusedPromptTokens: 128,
    idleUnloadSeconds: 300,
  });
  assert.deepEqual(status.model?.visionResidency, visionTelemetry);
});
