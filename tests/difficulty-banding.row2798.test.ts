// Run with: node --import tsx --test tests/difficulty-banding.row2798.test.ts
// Row 2798 (specs/difficulty-banding-row2798.md).
import assert from "node:assert/strict";
import test from "node:test";
import {
  auditVerifier, bandForRate, bandSamples, heldOutComparison, parseDifficultyBandReport, selectBand, VerifierRefusedError,
} from "../packages/shared/src/train-and-export/index.ts";

const scores = [
  { id: "a", attempts: 4, passes: 4 }, { id: "b", attempts: 4, passes: 3 }, { id: "c", attempts: 4, passes: 2 },
  { id: "d", attempts: 4, passes: 1 }, { id: "e", attempts: 4, passes: 0 }, { id: "f", attempts: 0, passes: 0 },
];

test("default thresholds band by pass rate with inclusive boundaries", () => {
  const { samples, report } = bandSamples(scores);
  assert.deepEqual(samples.map((s) => s.band), ["easy", "medium", "medium", "hard", "hard", null]);
  assert.equal(bandForRate(0.8), "easy");
  assert.equal(bandForRate(0.3), "hard");
  assert.equal(bandForRate(0.5), "medium");
  assert.deepEqual([report.bands.easy.size, report.bands.medium.size, report.bands.hard.size, report.unscored], [1, 2, 2, 1]);
  assert.equal(report.hardWithZeroPasses, 1);
  assert.equal(report.k, 4);
  assert.equal(report.verifierAudit, null);
});

test("thresholds are user-settable and validated", () => {
  const { report } = bandSamples(scores, { thresholds: { easyMin: 1, hardMax: 0.5 } });
  assert.deepEqual([report.bands.easy.size, report.bands.medium.size, report.bands.hard.size], [1, 1, 3]);
  assert.throws(() => bandSamples(scores, { thresholds: { easyMin: 0.3, hardMax: 0.3 } }), RangeError);
  assert.throws(() => bandSamples(scores, { thresholds: { easyMin: 1.2, hardMax: 0.1 } }), RangeError);
});

test("selectBand keeps original order and never selects unscored rows", () => {
  const rows = scores.map((s) => ({ id: s.id })).reverse();
  const { samples } = bandSamples(scores);
  assert.deepEqual(selectBand(rows, samples, ["hard"]).map((r) => r.id), ["e", "d"]);
  assert.deepEqual(selectBand(rows, samples, ["easy", "medium", "hard"]).map((r) => r.id), ["e", "d", "c", "b", "a"]);
});

test("invalid scores and duplicate ids are rejected", () => {
  assert.throws(() => bandSamples([{ id: "x", attempts: 2, passes: 3 }]));
  assert.throws(() => bandSamples([{ id: "x", attempts: 2, passes: 1 }, { id: "x", attempts: 2, passes: 1 }]), /duplicate/);
});

test("an unusable verifier audit refuses; a usable one is recorded", async () => {
  const gold = Array.from({ length: 20 }, (_, i) => ({ id: `g${i}`, sample: i % 2, label: (i % 2 ? "good" : "bad") as "good" | "bad" }));
  const sloppy = await auditVerifier(() => true, gold, { maxFalsePositiveRate: 0.1 });
  assert.equal(sloppy.usable, false);
  assert.throws(() => bandSamples(scores, { audit: sloppy }), VerifierRefusedError);
  const good = await auditVerifier((s) => s === 1, gold, { maxFalsePositiveRate: 0.1 });
  const { report } = bandSamples(scores, { audit: good });
  assert.equal(report.verifierAudit?.usable, true);
});

test("report with held-out comparison round trips and records a loss honestly", () => {
  const cmp = [heldOutComparison("hard-only", 2, 0.5, 0.45, 40), heldOutComparison("full", 5, 0.5, 0.55, 40)];
  const { report } = bandSamples(scores, { heldOut: cmp });
  const parsed = parseDifficultyBandReport(JSON.parse(JSON.stringify(report)));
  assert.ok(parsed.heldOut[0]!.delta < 0);
  assert.ok(parsed.heldOut[1]!.delta > 0);
  assert.throws(() => parseDifficultyBandReport({ ...report, easyMin: 2 }));
});
