// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3088: hermetic tests for the trait-reader service (pure, no child process).
// Run with: node --test tests/trait-reader-3088.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTraitReaderConfig,
  compareArms,
  parseTraitReaderReceipt,
  signReport,
  spawnArgsFor,
  verifyReportSignature,
} from "../packages/desktop/src/main/training/traitReaderRow3088.ts";

const receipt = {
  format: "orvlet.trait-reader-receipt", version: 1, seeds: 4, modelsPerSeed: 2,
  frozenHash: "a".repeat(64), frozenHashInvariant: true,
  weightsArm: { accuracy: 0.875, featureDim: 48 },
  attentionArm: { accuracy: 0.75, featureDim: 15 },
  behavior: [{ seed: 1, sycophantAgrees: 3, controlAgrees: 0, probes: 3 }],
  offline: true,
};

test("the spawn uses python3 isolated mode", () => {
  const { command, args } = spawnArgsFor("/tmp/cfg.json", "/abs/orvlet_trait_reader_row3088.py");
  assert.equal(command, "python3");
  assert.deepEqual(args, ["-I", "/abs/orvlet_trait_reader_row3088.py", "/tmp/cfg.json"]);
});

test("buildTraitReaderConfig defaults to the synthetic path and validates", () => {
  const config = buildTraitReaderConfig({ out: "/tmp/r.json" });
  assert.equal(config.synthetic, true);
  assert.deepEqual(config.seeds, [1, 2, 3, 4]);
  assert.throws(() => buildTraitReaderConfig({ out: "" }), /output path/);
  assert.throws(() => buildTraitReaderConfig({ out: "/tmp/r.json", synthetic: false }), /modelPath/);
});

test("parseTraitReaderReceipt accepts a signed receipt and rejects malformed ones", () => {
  const signed = signReport(receipt as unknown as Record<string, unknown>);
  const parsed = parseTraitReaderReceipt(JSON.stringify(signed));
  assert.equal(parsed.frozenHashInvariant, true);
  assert.equal(parsed.weightsArm.accuracy, 0.875);
  assert.throws(() => parseTraitReaderReceipt(JSON.stringify({ format: "other", signature: "x" })), /not an orvlet/);
  assert.throws(() => parseTraitReaderReceipt(JSON.stringify({ ...receipt, frozenHash: "short", signature: "x" })), /64-hex/);
  assert.throws(() => parseTraitReaderReceipt(JSON.stringify({ ...receipt, weightsArm: { accuracy: 1 }, signature: "x" })), /featureDim/);
});

test("compareArms reports the more accurate arm honestly", () => {
  const parsed = parseTraitReaderReceipt(JSON.stringify(signReport(receipt as unknown as Record<string, unknown>)));
  const comparison = compareArms(parsed);
  assert.equal(comparison.weightsArmAccuracy, 0.875);
  assert.equal(comparison.attentionArmAccuracy, 0.75);
  assert.equal(comparison.winner, "weights");

  const tie = compareArms(parseTraitReaderReceipt(JSON.stringify(signReport({
    ...receipt, weightsArm: { accuracy: 0.5, featureDim: 4 }, attentionArm: { accuracy: 0.5, featureDim: 4 },
  } as unknown as Record<string, unknown>))));
  assert.equal(tie.winner, "tie");

  const attention = compareArms(parseTraitReaderReceipt(JSON.stringify(signReport({
    ...receipt, weightsArm: { accuracy: 0.5, featureDim: 4 }, attentionArm: { accuracy: 0.9, featureDim: 4 },
  } as unknown as Record<string, unknown>))));
  assert.equal(attention.winner, "attention");
});

test("the receipt signature covers the frozen-hash invariant", () => {
  const signed = signReport(receipt as unknown as Record<string, unknown>);
  assert.equal(verifyReportSignature(signed), true);
  const tampered = { ...signed, frozenHashInvariant: false };
  assert.equal(verifyReportSignature(tampered), false);
});
