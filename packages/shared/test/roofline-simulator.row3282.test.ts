// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Run with: pnpm exec tsx --test packages/shared/test/roofline-simulator.row3282.test.ts
// Ledger row 3282 (promoting science-001; specs/roofline-and-concurrency-bench.md): unit tests for
// the pure Apple Silicon M1-M6 Roofline & KV-Cache Bandwidth Simulator.
import assert from "node:assert/strict";
import test from "node:test";
import {
  APPLE_SILICON_CHIPS,
  getMeasuredM5MaxReferenceReceipts,
  KV_PRECISION_OPTIONS,
  matchAppleSiliconChip,
  ROOFLINE_CONTEXT_STEPS,
  simulateAppleSiliconRoofline,
} from "../src/roofline-simulator.js";

test("Apple Silicon chip catalog covers M1 through M6 across Base/Pro/Max/Ultra with honest specBasis labels", () => {
  const families = new Set(APPLE_SILICON_CHIPS.map((chip) => chip.family));
  for (const family of ["M1", "M2", "M3", "M4", "M5", "M6"] as const) {
    assert.ok(families.has(family), `Missing chip family ${family}`);
    const tiers = new Set(APPLE_SILICON_CHIPS.filter((c) => c.family === family).map((c) => c.tier));
    for (const tier of ["Base", "Pro", "Max", "Ultra"] as const) {
      assert.ok(tiers.has(tier), `Missing tier ${family} ${tier}`);
    }
  }
  const m5Max = APPLE_SILICON_CHIPS.find((c) => c.id === "m5-max")!;
  assert.equal(m5Max.specBasis, "published-apple-spec");
  assert.equal(m5Max.memoryBandwidthGBps, 614);

  const m6Chips = APPLE_SILICON_CHIPS.filter((c) => c.family === "M6");
  assert.ok(m6Chips.every((c) => c.specBasis === "projected-estimate"), "M6 profiles must be honestly marked projected-estimate");
});

test("hardware matcher detects Apple M5 Max + 128 GiB from OS metadata and falls back gracefully", () => {
  const matched = matchAppleSiliconChip("Apple M5 Max", 128 * 1024 ** 3);
  assert.equal(matched.detected, true);
  assert.equal(matched.chip.id, "m5-max");
  assert.equal(matched.unifiedMemoryGB, 128);

  const m1Pro = matchAppleSiliconChip("Apple M1 Pro", 32 * 1024 ** 3);
  assert.equal(m1Pro.detected, true);
  assert.equal(m1Pro.chip.id, "m1-pro");

  const unknown = matchAppleSiliconChip(undefined, undefined);
  assert.equal(unknown.detected, false);
  assert.equal(unknown.chip.id, "m5-max");
});

test("roofline math accurately separates memory-bandwidth-bound decode from compute-bound prefill and models MoE active params", () => {
  const dense = simulateAppleSiliconRoofline({
    chipId: "m5-max",
    unifiedMemoryGB: 128,
    activeParamsB: 30,
    totalParamsB: 30,
    weightPrecisionId: "mlx-4bit",
    kvPrecisionId: "fp16",
    contextTokens: 32_768,
  });

  assert.equal(dense.provenance, "theoretical-physics-bound");
  // Ridge point = 50 TFLOPS / 614 GB/s ≈ 81.43 FLOPs/byte
  assert.ok(Math.abs(dense.ridgePointFlopsPerByte - (50e12 / 614e9)) < 0.01);
  assert.equal(dense.decodeRegime, "memory-bandwidth-bound");
  assert.equal(dense.prefillRegime, "compute-bound");
  assert.equal(dense.curve.length, ROOFLINE_CONTEXT_STEPS.length);
  assert.ok(dense.theoreticalDecodeTps > dense.sustainedDecodeTps);

  // MoE with 30B total but only 3B active parameters streams far fewer weight bytes per decode token
  // while retaining the same total resident weight footprint.
  const moe = simulateAppleSiliconRoofline({
    chipId: "m5-max",
    unifiedMemoryGB: 128,
    activeParamsB: 3,
    totalParamsB: 30,
    weightPrecisionId: "mlx-4bit",
    kvPrecisionId: "fp16",
    contextTokens: 32_768,
  });
  assert.equal(moe.isMoe, true);
  assert.equal(moe.totalWeightGiB, dense.totalWeightGiB);
  assert.ok(moe.activeWeightGiB < dense.activeWeightGiB / 5);
  assert.ok(moe.theoreticalDecodeTps > dense.theoreticalDecodeTps * 2);
});

test("asymmetric KV-cache precision cuts KV memory and extends both memory and bandwidth context cliffs", () => {
  const fp16Kv = simulateAppleSiliconRoofline({
    chipId: "m4-max",
    unifiedMemoryGB: 36,
    activeParamsB: 27,
    totalParamsB: 27,
    weightPrecisionId: "mlx-4bit",
    kvPrecisionId: "fp16",
    contextTokens: 65_536,
  });
  const asymKv = simulateAppleSiliconRoofline({
    chipId: "m4-max",
    unifiedMemoryGB: 36,
    activeParamsB: 27,
    totalParamsB: 27,
    weightPrecisionId: "mlx-4bit",
    kvPrecisionId: "q8k-q4v",
    contextTokens: 65_536,
  });

  assert.equal(KV_PRECISION_OPTIONS.find((k) => k.id === "q8k-q4v")?.asymmetric, true);
  assert.ok(asymKv.kvBytesPerToken < fp16Kv.kvBytesPerToken * 0.5, "Q8 K + Q4 V must cut KV bytes >50% vs FP16");
  assert.ok(asymKv.memoryCliffTokens > fp16Kv.memoryCliffTokens * 2);
  assert.ok(asymKv.bandwidthCliffTokens > fp16Kv.bandwidthCliffTokens * 2);
  assert.ok(asymKv.theoreticalDecodeTps > fp16Kv.theoreticalDecodeTps);
});

test("measured M5 Max reference receipts remain strictly separated from theoretical physics estimates", () => {
  const receipts = getMeasuredM5MaxReferenceReceipts();
  assert.ok(receipts.length >= 4, "expected committed M5 Max receipts from frontier snapshot");
  for (const receipt of receipts) {
    assert.equal(receipt.provenance, "measured-m5-max-receipt");
    assert.equal(receipt.machine, "Apple M5 Max");
    assert.ok(receipt.decodeTps > 0);
    assert.match(receipt.measuredAt, /^\d{4}-\d{2}-\d{2}/u);
    assert.equal("receiptPath" in receipt, false, "the app never ships the path of a local record");
  }
});
