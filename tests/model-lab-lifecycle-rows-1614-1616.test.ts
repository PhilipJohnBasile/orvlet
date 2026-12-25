// Model Lab lifecycle (specs/model-lab-lifecycle-rows-1614-1616.md): registry
// promotion/rollback gates, drift proposals, and classical ML train/evaluate/
// export/reload. Pure local computation only; no IO, Python or network.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  assessRetraining,
  classicalSha256Hex,
  compareExperiments,
  populationStabilityIndex,
  predictClassical,
  projectRegistryStages,
  promoteToActive,
  rollbackToArtifact,
  trainClassicalModel,
  type RegistryExperiment,
} from "../packages/shared/src/train-and-export/index.ts";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function experiment(overrides: Partial<RegistryExperiment> = {}): RegistryExperiment {
  return {
    artifactId: "art-1", lineId: "line-1", jobId: "job-1",
    datasetSHA256: HASH_A, baseModel: "base", recipe: "lora-r8", seed: 1,
    evaluationSetSHA256: HASH_B, metricName: "held-out-loss",
    metric: { status: "measured", value: 1.0 }, metricDirection: "lower",
    cost: {
      elapsedSeconds: { status: "measured", value: 60 },
      peakMemoryBytes: { status: "missing", reason: "not profiled" },
    },
    outputSamples: [], createdAt: 1, ...overrides,
  };
}

test("registry: missing metrics are incomparable, never ranked as zero", () => {
  const missing = experiment({ artifactId: "art-2", metric: { status: "missing", reason: "no eval" } });
  assert.equal(compareExperiments(experiment(), missing).status, "incomparable");
  const otherEval = experiment({ artifactId: "art-3", evaluationSetSHA256: HASH_A });
  assert.equal(compareExperiments(experiment(), otherEval).status, "incomparable");
});

test("registry: promotion retires incumbent, regressed candidate refused, rollback restores", () => {
  const incumbent = experiment({ artifactId: "art-old", metric: { status: "measured", value: 1.0 } });
  const better = experiment({ artifactId: "art-new", metric: { status: "measured", value: 0.8 } });
  const worse = experiment({ artifactId: "art-worse", metric: { status: "measured", value: 1.5 } });
  const experiments = [incumbent, better, worse];
  const records = [{ artifactId: "art-old", stage: "active" as const, at: 1, reason: "initial" }];

  const refused = promoteToActive({ experiments, records, candidateArtifactId: "art-worse", at: 2, tolerance: 0 });
  assert.equal(refused.status, "refused");

  const promoted = promoteToActive({ experiments, records, candidateArtifactId: "art-new", at: 2, tolerance: 0 });
  assert.equal(promoted.status, "approved");
  if (promoted.status !== "approved") return;
  const afterPromote = [...records, ...promoted.records];
  const stages = projectRegistryStages(experiments, afterPromote);
  assert.equal(stages.get("art-new"), "active");
  assert.equal(stages.get("art-old"), "retired");

  const rolled = rollbackToArtifact({ experiments, records: afterPromote, artifactId: "art-old", at: 3 });
  assert.equal(rolled.status, "approved");
  if (rolled.status !== "approved") return;
  const afterRollback = projectRegistryStages(experiments, [...afterPromote, ...rolled.records]);
  assert.equal(afterRollback.get("art-old"), "active");
  assert.equal(afterRollback.get("art-new"), "retired");
  // Append-only: every artifact record still exists.
  assert.equal(afterRollback.size, 3);
});

test("drift: no policy never proposes; shifted data proposes with approval required", () => {
  const baseline = Array.from({ length: 100 }, (_, i) => i / 10);
  const shifted = baseline.map((v) => v + 5);
  const psi = populationStabilityIndex(baseline, shifted);
  assert.equal(psi.status, "measured");
  assert.equal(populationStabilityIndex([1, 2], shifted).status, "insufficient-data");

  const noPolicy = assessRetraining({
    policy: null, baselineSamples: baseline, currentSamples: shifted,
    baselineMetric: 1, currentMetric: 2, metricDirection: "lower",
  });
  assert.equal(noPolicy.status, "no-policy");

  const assessed = assessRetraining({
    policy: { maxPsi: 0.1, maxMetricRegression: 0.05, dataScope: "approved eval set v2", maxComputeSeconds: 600 },
    baselineSamples: baseline, currentSamples: shifted,
    baselineMetric: 1, currentMetric: 1.2, metricDirection: "lower",
  });
  assert.equal(assessed.status, "propose-retraining");
  if (assessed.status === "propose-retraining") {
    assert.equal(assessed.proposal.requiresExplicitApproval, true);
    assert.ok(assessed.triggers.includes("drift"));
  }

  const calm = assessRetraining({
    policy: { maxPsi: 0.25, maxMetricRegression: 0.05, dataScope: "s", maxComputeSeconds: 60 },
    baselineSamples: baseline, currentSamples: baseline,
    baselineMetric: 1, currentMetric: 1.01, metricDirection: "lower",
  });
  assert.equal(calm.status, "within-policy");
});

test("classical ML: classification, regression and forecasting train, export and reload", () => {
  // Separable binary classification.
  const classRows: number[][] = []; const classY: number[] = [];
  for (let i = 0; i < 40; i += 1) {
    const cls = i % 2;
    classRows.push([cls * 4 + (i % 5) * 0.1 + i * 0.001, cls * 3 - (i % 3) * 0.1]);
    classY.push(cls);
  }
  const classification = trainClassicalModel({
    task: "classification", algorithm: "logistic-regression",
    dataset: { featureNames: ["x", "y"], targetName: "label", rows: classRows, targets: classY, classLabels: ["no", "yes"] },
  });
  assert.equal(classification.status, "trained");
  if (classification.status === "trained") {
    assert.ok(classification.metrics.accuracy! >= 0.9);
    assert.equal(predictClassical(classification.artifact, [4.1, 3.0]), 1);
    assert.match(classification.modelCard, /Model card/);
  }

  // y = 2a + 3b + 1 regression.
  const regRows: number[][] = []; const regY: number[] = [];
  for (let i = 0; i < 40; i += 1) {
    const a = i % 7; const b = i;
    regRows.push([a, b]); regY.push(2 * a + 3 * b + 1);
  }
  const regression = trainClassicalModel({
    task: "regression", algorithm: "ridge-regression",
    dataset: { featureNames: ["a", "b"], targetName: "y", rows: regRows, targets: regY },
  });
  assert.equal(regression.status, "trained");
  if (regression.status === "trained") {
    assert.ok(regression.metrics.r2! > 0.95);
    assert.ok(Math.abs(predictClassical(regression.artifact, [2, 2])! - 11) < 1.5);
  }

  // Periodic series forecasting.
  const series = Array.from({ length: 60 }, (_, i) => 10 + Math.sin(i / 3) * 2 + i * 0.05);
  const forecast = trainClassicalModel({
    task: "forecasting", algorithm: "lag-ridge-forecast",
    dataset: { featureNames: ["value"], targetName: "value-next", rows: series.map((v) => [v]), targets: series },
    lags: 4, seasonLength: 4,
  });
  assert.equal(forecast.status, "trained");
  if (forecast.status === "trained") {
    assert.ok(Number.isFinite(forecast.metrics.mae));
    assert.ok(Number.isFinite(forecast.metrics.seasonalNaiveMae));
  }
});

test("classical ML: leakage and unsupported pairs fail closed", () => {
  const rows = Array.from({ length: 12 }, (_, i) => [i, i * 2]);
  const targets = rows.map((r) => r[0]! + r[1]!);
  const leaky = trainClassicalModel({
    task: "regression", algorithm: "ridge-regression",
    dataset: { featureNames: ["a", "y"], targetName: "y", rows, targets },
  });
  assert.equal(leaky.status, "refused");
  const unsupported = trainClassicalModel({
    task: "classification", algorithm: "ridge-regression",
    dataset: { featureNames: ["a", "b"], targetName: "y", rows, targets },
  });
  assert.equal(unsupported.status, "refused");
  const missing = trainClassicalModel({
    task: "regression", algorithm: "ridge-regression",
    dataset: { featureNames: ["a", "b"], targetName: "y", rows: rows.map((r, i) => (i === 0 ? [Number.NaN, 1] : r)), targets },
  });
  assert.equal(missing.status, "refused");
});

test("classical ML: pure SHA-256 matches Node crypto (preload-safe barrel)", () => {
  const vectors = [
    "",
    "abc",
    "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
    JSON.stringify({ rows: [[1, 2.5], [3, 4]], targets: [5, 6] }),
    "x".repeat(1000),
  ];
  for (const vector of vectors) {
    assert.equal(classicalSha256Hex(vector), createHash("sha256").update(vector, "utf8").digest("hex"));
  }
  // The train-and-export barrel is imported by the sandboxed preload; a single
  // node: import there kills the whole window (module not found: crypto).
  const barrelDir = join(import.meta.dirname, "..", "packages", "shared", "src", "train-and-export");
  for (const file of readdirSync(barrelDir)) {
    if (!file.endsWith(".ts")) continue;
    assert.doesNotMatch(readFileSync(join(barrelDir, file), "utf8"), /from "node:/u, `${file} must stay preload-safe`);
  }
});
