// Run with: pnpm exec tsx --test tests/optimization-matrix.row2656.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateOptimizationMatrix,
  formatMatrixVerdictStatus,
  type MatrixPrompt,
  type MatrixProvenance,
} from "../packages/shared/src/optimization-matrix.ts";

const cell = (rates: number[], hash = "h") => ({ tokensPerSecond: rates, outputHash: hash });
const prompt = (id: string, base: number, candidate: number, hash = "h"): MatrixPrompt => ({ id, baseline: cell([base, base]), candidate: cell([candidate, candidate], hash) });
const validReleaseProvenance: MatrixProvenance = {
  buildConfiguration: "release",
  gitCommit: "8230a00d9a",
  gitDirty: false,
  debugAssertions: false,
  binarySha256: "a".repeat(64),
  modelPackSha256: "b".repeat(64),
  chip: "M5 Max",
  thermalState: "nominal",
};

test("a single-prompt win is not accepted (the PILOT K6 lesson)", () => {
  const result = evaluateOptimizationMatrix([prompt("p1", 1.70, 1.735)]);
  assert.equal(result.verdict, "invalid");
  assert.match(result.reasons.join(" "), /at least 3 held-out prompts/u);
});

test("a hit-rate-style win on one prompt that loses on the median is rejected", () => {
  const result = evaluateOptimizationMatrix([prompt("p1", 1.70, 1.735), prompt("p2", 1.50, 1.38), prompt("p3", 1.42, 1.30)]);
  assert.equal(result.verdict, "reject");
  assert.ok(result.pairedMedianChangePercent! < 0);
  assert.match(result.reasons.join(" "), /below the 2% bar/u);
});

test("a hash mismatch makes the matrix invalid whatever the speed", () => {
  const result = evaluateOptimizationMatrix([prompt("p1", 1, 2), prompt("p2", 1, 2, "other"), prompt("p3", 1, 2)]);
  assert.equal(result.verdict, "invalid");
  assert.match(result.reasons.join(" "), /p2: output hash differs/u);
});

test("a consistent gain on three prompts is accepted with the per-prompt changes reported", () => {
  const result = evaluateOptimizationMatrix([prompt("p1", 1.42, 1.60), prompt("p2", 1.50, 1.68), prompt("p3", 1.58, 1.72)]);
  assert.equal(result.verdict, "accept");
  assert.ok(result.pairedMedianChangePercent! > 8 && result.pairedMedianChangePercent! < 13);
  assert.deepEqual(Object.keys(result.perPromptChangePercent), ["p1", "p2", "p3"]);
});

test("one badly losing prompt blocks an otherwise good median", () => {
  const result = evaluateOptimizationMatrix([prompt("p1", 1, 1.3), prompt("p2", 1, 1.3), prompt("p3", 1, 0.9)]);
  assert.equal(result.verdict, "reject");
  assert.match(result.reasons.join(" "), /worst prompt lost 10/u);
});

test("negative control: debug-build provenance is always invalid (prevents debug-test ratio inflation)", () => {
  const result = evaluateOptimizationMatrix(
    [prompt("p1", 4.19, 23.0), prompt("p2", 4.2, 23.1), prompt("p3", 4.18, 22.9)],
    { provenance: { ...validReleaseProvenance, buildConfiguration: "debug", debugAssertions: true } },
  );
  assert.equal(result.verdict, "invalid");
  assert.match(result.reasons.join(" "), /buildConfiguration must be "release"/u);
  assert.match(result.reasons.join(" "), /debugAssertions must be false/u);
});

test("negative control: dirty git tree or missing strict hashes invalidate the receipt", () => {
  const dirty = evaluateOptimizationMatrix(
    [prompt("p1", 50, 60), prompt("p2", 52, 62), prompt("p3", 48, 58)],
    { provenance: { ...validReleaseProvenance, gitDirty: true } },
  );
  assert.equal(dirty.verdict, "invalid");
  assert.match(dirty.reasons.join(" "), /git working tree is dirty/u);

  const missingSeal = evaluateOptimizationMatrix(
    [prompt("p1", 50, 60), prompt("p2", 52, 62), prompt("p3", 48, 58)],
    { strictProvenance: true },
  );
  assert.equal(missingSeal.verdict, "invalid");
  assert.match(missingSeal.reasons.join(" "), /missing release provenance seal/u);
});

test("negative control: usleep-injected measured span (sleepNs > 0) is marked synthetic and invalid", () => {
  const result = evaluateOptimizationMatrix([
    { id: "p1", baseline: { tokensPerSecond: [50], outputHash: "h", sleepNs: 400_000 }, candidate: cell([100]) },
    prompt("p2", 50, 100),
    prompt("p3", 50, 100),
  ]);
  assert.equal(result.verdict, "invalid");
  assert.match(result.reasons.join(" "), /synthetic/u);
});

test("negative control: swap-growing speedup and oversized GPU->CPU speculative copy are rejected", () => {
  const swapGrowth = evaluateOptimizationMatrix([
    { id: "p1", baseline: cell([50]), candidate: { tokensPerSecond: [70], outputHash: "h", swapDeltaBytes: 128 * 1024 * 1024 } },
    prompt("p2", 50, 70),
    prompt("p3", 50, 70),
  ]);
  assert.equal(swapGrowth.verdict, "reject");
  assert.match(swapGrowth.reasons.join(" "), /swap growth/u);

  const giantSoftmaxCopy = evaluateOptimizationMatrix([
    { id: "p1", baseline: cell([50]), candidate: { tokensPerSecond: [70], outputHash: "h", gpuToCpuCopyBytes: 12 * 1024 * 1024 } },
    prompt("p2", 50, 70),
    prompt("p3", 50, 70),
  ]);
  assert.equal(giantSoftmaxCopy.verdict, "reject");
  assert.match(giantSoftmaxCopy.reasons.join(" "), /GPU->CPU transfer/u);
});

test("negative control: implausible baseline outside hardware envelope refuses ratio claims", () => {
  const suspect = evaluateOptimizationMatrix(
    [prompt("p1", 4.19, 23.0), prompt("p2", 4.2, 23.1), prompt("p3", 4.18, 22.9)],
    { provenance: validReleaseProvenance, strictProvenance: true, baselinePlausibilityRange: [25, 160] },
  );
  assert.equal(suspect.verdict, "invalid");
  assert.match(suspect.reasons.join(" "), /suspect baseline median/u);

  const plausible = evaluateOptimizationMatrix(
    [prompt("p1", 80, 96), prompt("p2", 82, 98), prompt("p3", 78, 94)],
    { provenance: validReleaseProvenance, strictProvenance: true, baselinePlausibilityRange: [25, 160] },
  );
  assert.equal(plausible.verdict, "accept");
  assert.match(formatMatrixVerdictStatus(plausible), /^accept \(paired median \+20\./u);
});

test("negative control: all-error matrix formats as invalid status with failure counts", () => {
  const empty = evaluateOptimizationMatrix([]);
  assert.equal(empty.verdict, "invalid");
  assert.equal(
    formatMatrixVerdictStatus(empty, { totalCells: 18, errorCells: 18 }),
    "invalid (18/18 cells failed) — A matrix needs at least 3 held-out prompts; got 0.",
  );
});
