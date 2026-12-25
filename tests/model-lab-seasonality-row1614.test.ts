// Row 1614 seasonality detector (specs/model-lab-lifecycle-rows-1614-1616.md,
// "Seasonality detector contract"): bounded, deterministic, pure lag-L
// autocorrelation over a linear-detrended series at the policy's recorded
// seasonLength. Decision-support only: it never changes a drift assessment
// and never becomes a retraining trigger. Synthetic series only; the
// threshold has no real-series validation yet.
import assert from "node:assert/strict";
import test from "node:test";
import {
  detectSeasonality,
  detectSeasonalityFromMonitoring,
  driftDecisionRecordSchema,
  driftDecisionSupportFromMonitoring,
  seasonalityAssessmentSchema,
  SEASONALITY_AUTOCORRELATION_THRESHOLD,
  SEASONALITY_MAX_POINTS,
  SEASONALITY_MAX_SEASON_LENGTH,
  type ModelEvaluationRecord,
  type RetrainingPolicy,
  type SeasonalityPoint,
} from "../packages/shared/src/train-and-export/index.ts";

const DAY = 86_400_000;
const AT = 1_700_000_000_000;
const EVAL_HASH = "e".repeat(64);

/** Deterministic LCG noise in [-0.5, 0.5); no ambient randomness in tests. */
function noise(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32 - 0.5;
  };
}

function series(fn: (i: number) => number, count: number): SeasonalityPoint[] {
  return Array.from({ length: count }, (_, i) => ({ at: AT + i * DAY, value: fn(i) }));
}

function seasonalSeries(count = 70, seasonLength = 7): SeasonalityPoint[] {
  const nz = noise(42);
  return series((i) => 10 + 4 * Math.sin((2 * Math.PI * i) / seasonLength) + 0.05 * i + 2 * nz(), count);
}

test("seasonality: known seasonal synthetic series is detected at the named lag only", () => {
  const detected = detectSeasonality({ points: seasonalSeries(), seasonLength: 7 });
  assert.equal(detected.status, "seasonal");
  if (detected.status !== "seasonal") return;
  assert.ok(detected.autocorrelation >= SEASONALITY_AUTOCORRELATION_THRESHOLD);
  assert.equal(detected.threshold, SEASONALITY_AUTOCORRELATION_THRESHOLD);
  assert.equal(detected.completeCycles, 10);
  assert.equal(detected.nominalGap, DAY);
  // The stored shape round-trips through the persistence schema unchanged.
  assert.deepEqual(seasonalityAssessmentSchema.parse(detected), detected);

  // Same series read at a wrong lag is not seasonal: the length is tested, never searched.
  const wrongLag = detectSeasonality({ points: seasonalSeries(), seasonLength: 5 });
  assert.equal(wrongLag.status, "not-seasonal");

  // A stricter caller threshold above the measured correlation flips the claim off.
  const strict = detectSeasonality({ points: seasonalSeries(), seasonLength: 7, threshold: 0.999 });
  assert.equal(strict.status, "not-seasonal");
  if (strict.status === "not-seasonal") assert.equal(strict.threshold, 0.999);
});

test("seasonality: non-seasonal series are not flagged", () => {
  const nz = noise(7);
  const noisy = detectSeasonality({ points: series((i) => 10 + 0.05 * i + 6 * nz(), 70), seasonLength: 7 });
  assert.equal(noisy.status, "not-seasonal");
  if (noisy.status === "not-seasonal") {
    assert.ok(Math.abs(noisy.autocorrelation) < SEASONALITY_AUTOCORRELATION_THRESHOLD);
  }

  // A pure trend is degenerate after detrending, a constant has no variation:
  // both refuse rather than emit any seasonal claim.
  assert.equal(detectSeasonality({ points: series((i) => 1 + 0.5 * i, 70), seasonLength: 7 }).status, "insufficient-data");
  assert.equal(detectSeasonality({ points: series(() => 3, 70), seasonLength: 7 }).status, "insufficient-data");
});

test("seasonality: too-short, irregular and invalid inputs refuse; in-tolerance jitter does not", () => {
  // Exactly 3 complete cycles is the boundary that passes; 2 cycles refuse.
  assert.equal(detectSeasonality({ points: seasonalSeries(21), seasonLength: 7 }).status, "seasonal");
  assert.equal(detectSeasonality({ points: seasonalSeries(20), seasonLength: 7 }).status, "insufficient-data");
  assert.equal(detectSeasonality({ points: seasonalSeries(14), seasonLength: 7 }).status, "insufficient-data");

  // A missing evaluation (one 2x gap), a duplicate timestamp and a non-finite value all refuse.
  const gapped = seasonalSeries().filter((_, i) => i !== 30);
  assert.equal(detectSeasonality({ points: gapped, seasonLength: 7 }).status, "insufficient-data");
  const duplicated = seasonalSeries();
  duplicated[10] = { ...duplicated[10]!, at: duplicated[9]!.at };
  assert.equal(detectSeasonality({ points: duplicated, seasonLength: 7 }).status, "insufficient-data");
  const nan = seasonalSeries().map((point, i) => (i === 5 ? { ...point, value: Number.NaN } : point));
  assert.equal(detectSeasonality({ points: nan, seasonLength: 7 }).status, "insufficient-data");

  // Gaps alternating within +/-25% of the nominal gap still count as regularly spaced.
  let at = AT;
  const base = seasonalSeries();
  const jittered = base.map((point, i) => {
    if (i > 0) at += i % 2 === 0 ? DAY * 0.9 : DAY * 1.1;
    return { ...point, at };
  });
  assert.equal(detectSeasonality({ points: jittered, seasonLength: 7 }).status, "seasonal");
});

test("seasonality: bounds are enforced before any claim", () => {
  const points = seasonalSeries();
  for (const seasonLength of [0, 1, 2.5, -7, SEASONALITY_MAX_SEASON_LENGTH + 1, 10_000, Number.NaN]) {
    assert.equal(detectSeasonality({ points, seasonLength }).status, "insufficient-data", `seasonLength ${seasonLength}`);
  }
  for (const threshold of [0, -0.5, 1.5, Number.NaN]) {
    assert.equal(detectSeasonality({ points, seasonLength: 7, threshold }).status, "insufficient-data", `threshold ${threshold}`);
  }
  // A perfectly seasonal series above the point cap still refuses.
  const huge = series((i) => Math.sin((2 * Math.PI * i) / 7), SEASONALITY_MAX_POINTS + 1);
  assert.equal(detectSeasonality({ points: huge, seasonLength: 7 }).status, "insufficient-data");
  assert.equal(detectSeasonality({ points: [], seasonLength: 7 }).status, "insufficient-data");
});

test("seasonality: deterministic, including under input reordering", () => {
  const points = seasonalSeries();
  const first = detectSeasonality({ points, seasonLength: 7 });
  assert.deepEqual(detectSeasonality({ points, seasonLength: 7 }), first);
  assert.deepEqual(detectSeasonality({ points: [...points].reverse(), seasonLength: 7 }), first);
});

const POLICY: RetrainingPolicy = {
  maxPsi: 0.25,
  maxMetricRegression: 0.5,
  dataScope: "approved eval set v1",
  maxComputeSeconds: 600,
  seasonLength: 7,
};

function evaluationRecords(
  metric: (i: number) => number,
  count = 42,
  overrides: (i: number) => Partial<ModelEvaluationRecord> = () => ({}),
): ModelEvaluationRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    format: "orvlet.model-evaluation" as const,
    version: 1 as const,
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    artifactId: "model-v1",
    lineId: "line-1",
    evaluationSetSHA256: EVAL_HASH,
    evaluationSetVersion: "eval-v1",
    metricName: "rmse",
    metricDirection: "lower" as const,
    metric: { status: "measured" as const, value: metric(i) },
    numericSamples: Array.from({ length: 100 }, (_, j) => j / 10),
    evaluatedAt: AT + i * DAY,
    ...overrides(i),
  }));
}

test("seasonality from monitoring: reads the metric series and refuses incomparable records", () => {
  const seasonalMetric = (i: number) => 1 + 0.1 * Math.sin((2 * Math.PI * i) / 7);
  const records = evaluationRecords(seasonalMetric);
  assert.equal(
    detectSeasonalityFromMonitoring({ policy: POLICY, records, artifactId: "model-v1" }).status,
    "seasonal",
  );
  // Records of other artifacts never join the series.
  const mixed = [...records, ...evaluationRecords(() => 9, 10, () => ({ artifactId: "other" }))];
  assert.equal(
    detectSeasonalityFromMonitoring({ policy: POLICY, records: mixed, artifactId: "model-v1" }).status,
    "seasonal",
  );

  // No policy, or a policy with no recorded season length: never inferred.
  assert.equal(
    detectSeasonalityFromMonitoring({ policy: null, records, artifactId: "model-v1" }).status,
    "insufficient-data",
  );
  const { seasonLength: _dropped, ...policyWithoutSeason } = POLICY;
  assert.equal(
    detectSeasonalityFromMonitoring({ policy: policyWithoutSeason, records, artifactId: "model-v1" }).status,
    "insufficient-data",
  );

  // A different evaluation set mid-series or a missing metric refuses the series.
  const otherHash = evaluationRecords(seasonalMetric, 42, (i) =>
    i === 10 ? { evaluationSetSHA256: "f".repeat(64) } : {},
  );
  assert.equal(
    detectSeasonalityFromMonitoring({ policy: POLICY, records: otherHash, artifactId: "model-v1" }).status,
    "insufficient-data",
  );
  const missing = evaluationRecords(seasonalMetric, 42, (i) =>
    i === 3 ? { metric: { status: "missing" as const, reason: "not run" } } : {},
  );
  assert.equal(
    detectSeasonalityFromMonitoring({ policy: POLICY, records: missing, artifactId: "model-v1" }).status,
    "insufficient-data",
  );
});

test("seasonality is decision-support: it never creates or changes a retraining proposal", () => {
  // Seasonal metric, calm drift: the assessment stays within-policy. A positive
  // seasonality result alone proposes nothing and approves nothing.
  const records = evaluationRecords((i) => 1 + 0.1 * Math.sin((2 * Math.PI * i) / 7));
  const support = driftDecisionSupportFromMonitoring({ policy: POLICY, records, artifactId: "model-v1" });
  assert.equal(support.seasonality.status, "seasonal");
  assert.equal(support.assessment.status, "within-policy");

  // Real drift still proposes on the original triggers only; seasonality rides along.
  const drifted = evaluationRecords((i) => 1 + 0.1 * Math.sin((2 * Math.PI * i) / 7) + (i >= 41 ? 3 : 0), 42, (i) =>
    i === 41 ? { numericSamples: Array.from({ length: 100 }, (_, j) => j / 10 + 5) } : {},
  );
  const driftedSupport = driftDecisionSupportFromMonitoring({ policy: POLICY, records: drifted, artifactId: "model-v1" });
  assert.equal(driftedSupport.assessment.status, "propose-retraining");
  if (driftedSupport.assessment.status === "propose-retraining") {
    assert.deepEqual([...driftedSupport.assessment.triggers].sort(), ["drift", "metric-regression"]);
    assert.equal(driftedSupport.assessment.proposal.requiresExplicitApproval, true);
  }

  // The decision record stores the seasonality result, and pre-slice records still parse.
  const record = {
    format: "orvlet.drift-decision" as const,
    version: 1 as const,
    id: "00000000-0000-4000-8000-000000000099",
    assessedAt: AT,
    policy: POLICY,
    assessment: driftedSupport.assessment,
    dataRefresh: { status: "no-cadence" as const, reason: "manual" },
    seasonality: driftedSupport.seasonality,
  };
  assert.deepEqual(driftDecisionRecordSchema.parse(record), record);
  const { seasonality: _omitted, ...legacy } = record;
  assert.deepEqual(driftDecisionRecordSchema.parse(legacy), legacy);
});
