/**
 * Bounded seasonality detector (specs/model-lab-lifecycle-rows-1614-1616.md,
 * row 1614 "Seasonality detector contract"). Pure and decision-support only:
 * it tests whether a caller-supplied timestamped series repeats at the
 * policy's recorded seasonLength (never searched or inferred) via the
 * linear-detrended lag-seasonLength autocorrelation. A positive result may
 * be stored beside a drift decision record; it is never a retraining
 * trigger and changes no assessment status.
 */
import { z } from "zod";
import type { RetrainingAssessment, RetrainingPolicy } from "./driftRetrainingRow1614.js";
import {
  assessRetrainingFromMonitoring,
  evaluationsForArtifact,
  type ModelEvaluationRecord,
} from "./retrainReplaceChainRow1614.js";

/** Point cap, matching the lifecycle store's evaluation-record bound. */
export const SEASONALITY_MAX_POINTS = 5_000;
/** Detector bound; the policy schema records up to 10,000, which refuses here. */
export const SEASONALITY_MAX_SEASON_LENGTH = 1_000;
export const SEASONALITY_MIN_SEASON_LENGTH = 2;
/** Complete cycles required before any seasonal claim is made. */
export const SEASONALITY_MIN_CYCLES = 3;
/** Autocorrelation at or above this named threshold counts as seasonal. */
export const SEASONALITY_AUTOCORRELATION_THRESHOLD = 0.6;
/** Largest allowed gap deviation from the nominal gap, as a share of it. */
export const SEASONALITY_MAX_GAP_DEVIATION = 0.25;

export interface SeasonalityPoint {
  readonly at: number;
  readonly value: number;
}

export interface SeasonalityMeasured {
  readonly autocorrelation: number;
  readonly threshold: number;
  readonly seasonLength: number;
  readonly pointCount: number;
  readonly completeCycles: number;
  /** Lower median of the consecutive timestamp gaps, in the caller's time units. */
  readonly nominalGap: number;
}

export type SeasonalityAssessment =
  | ({ status: "seasonal" } & SeasonalityMeasured)
  | ({ status: "not-seasonal" } & SeasonalityMeasured)
  | { status: "insufficient-data"; reason: string };

const measuredFields = {
  autocorrelation: z.number().finite().min(-1).max(1),
  threshold: z.number().finite().positive().max(1),
  seasonLength: z.number().int().min(SEASONALITY_MIN_SEASON_LENGTH).max(SEASONALITY_MAX_SEASON_LENGTH),
  pointCount: z.number().int().positive().max(SEASONALITY_MAX_POINTS),
  completeCycles: z.number().int().positive(),
  nominalGap: z.number().finite().positive(),
};

/** The detector result, validated for storage beside a drift decision record. */
export const seasonalityAssessmentSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("seasonal"), ...measuredFields }),
  z.strictObject({ status: z.literal("not-seasonal"), ...measuredFields }),
  z.strictObject({ status: z.literal("insufficient-data"), reason: z.string().min(1).max(512) }),
]) satisfies z.ZodType<SeasonalityAssessment>;

const insufficient = (reason: string): SeasonalityAssessment => ({ status: "insufficient-data", reason });

/** Residual variation below this share of the raw variation is floating-point residue, not signal. */
const DEGENERATE_SHARE = 1e-12;

/**
 * Detect seasonality at exactly one caller-named season length. Total over
 * any input: out-of-bound, too-short, irregular or degenerate series report
 * `insufficient-data` instead of a claim.
 */
export function detectSeasonality(input: {
  points: readonly SeasonalityPoint[];
  seasonLength: number;
  /** Override for the named default threshold; must lie in (0, 1]. */
  threshold?: number;
}): SeasonalityAssessment {
  const threshold = input.threshold ?? SEASONALITY_AUTOCORRELATION_THRESHOLD;
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    return insufficient("The seasonality threshold must be a finite value in (0, 1].");
  }
  const { seasonLength } = input;
  if (
    !Number.isInteger(seasonLength) ||
    seasonLength < SEASONALITY_MIN_SEASON_LENGTH ||
    seasonLength > SEASONALITY_MAX_SEASON_LENGTH
  ) {
    return insufficient(
      `Season length must be an integer in ${SEASONALITY_MIN_SEASON_LENGTH}..${SEASONALITY_MAX_SEASON_LENGTH} samples.`,
    );
  }
  if (input.points.length > SEASONALITY_MAX_POINTS) {
    return insufficient(`Seasonality is bounded to at most ${SEASONALITY_MAX_POINTS} points.`);
  }
  const minPoints = SEASONALITY_MIN_CYCLES * seasonLength;
  if (input.points.length < minPoints) {
    return insufficient(
      `Seasonality needs at least ${SEASONALITY_MIN_CYCLES} complete cycles (${minPoints} points at season length ${seasonLength}).`,
    );
  }
  if (input.points.some((point) => !Number.isFinite(point.at) || !Number.isFinite(point.value))) {
    return insufficient("Seasonality points need finite timestamps and values; nothing is filtered out.");
  }
  const points = [...input.points].sort((a, b) => a.at - b.at);
  const gaps = points.slice(1).map((point, i) => point.at - points[i]!.at);
  const nominalGap = [...gaps].sort((a, b) => a - b)[Math.floor((gaps.length - 1) / 2)]!;
  if (!(nominalGap > 0) || gaps.some((gap) => Math.abs(gap - nominalGap) > SEASONALITY_MAX_GAP_DEVIATION * nominalGap)) {
    return insufficient("Series timestamps are not regularly spaced; seasonal lag is meaningless.");
  }

  const values = points.map((point) => point.value);
  const n = values.length;
  const meanIndex = (n - 1) / 2;
  const meanValue = values.reduce((sum, value) => sum + value, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let rawVariation = 0;
  for (let i = 0; i < n; i += 1) {
    const di = i - meanIndex;
    const dv = values[i]! - meanValue;
    sxx += di * di;
    sxy += di * dv;
    rawVariation += dv * dv;
  }
  const slope = sxy / sxx;
  const residuals = values.map((value, i) => value - (meanValue + slope * (i - meanIndex)));
  const residualVariation = residuals.reduce((sum, value) => sum + value * value, 0);
  if (residualVariation <= DEGENERATE_SHARE * rawVariation || residualVariation === 0) {
    return insufficient("Series has no residual variation after linear detrending (constant or a straight line).");
  }

  const current = residuals.slice(seasonLength);
  const lagged = residuals.slice(0, n - seasonLength);
  const meanOf = (segment: readonly number[]) => segment.reduce((sum, value) => sum + value, 0) / segment.length;
  const meanCurrent = meanOf(current);
  const meanLagged = meanOf(lagged);
  let numerator = 0;
  let currentVariation = 0;
  let laggedVariation = 0;
  for (let i = 0; i < current.length; i += 1) {
    const dc = current[i]! - meanCurrent;
    const dl = lagged[i]! - meanLagged;
    numerator += dc * dl;
    currentVariation += dc * dc;
    laggedVariation += dl * dl;
  }
  if (
    currentVariation <= DEGENERATE_SHARE * residualVariation ||
    laggedVariation <= DEGENERATE_SHARE * residualVariation
  ) {
    return insufficient("A lag segment has no residual variation; autocorrelation is undefined.");
  }
  const autocorrelation = Math.min(1, Math.max(-1, numerator / Math.sqrt(currentVariation * laggedVariation)));
  const measured: SeasonalityMeasured = {
    autocorrelation,
    threshold,
    seasonLength,
    pointCount: n,
    completeCycles: Math.floor(n / seasonLength),
    nominalGap,
  };
  return autocorrelation >= threshold ? { status: "seasonal", ...measured } : { status: "not-seasonal", ...measured };
}

/**
 * Seasonality of one artifact's monitored held-out metric, at the policy's
 * recorded season length. Records that mix evaluation sets or metrics, or
 * carry a missing metric, refuse instead of forming a series.
 */
export function detectSeasonalityFromMonitoring(input: {
  policy: RetrainingPolicy | null;
  records: readonly ModelEvaluationRecord[];
  artifactId: string;
  threshold?: number;
}): SeasonalityAssessment {
  if (!input.policy) {
    return insufficient("No explicit retraining policy; seasonality requires the policy's season length.");
  }
  if (input.policy.seasonLength === undefined) {
    return insufficient("The policy records no season length; seasonality is never inferred.");
  }
  const evaluations = evaluationsForArtifact(input.records, input.artifactId);
  const first = evaluations[0];
  if (!first) return insufficient("No evaluation records for this artifact.");
  if (evaluations.some((record) => record.metric.status === "missing")) {
    return insufficient("A monitored metric is missing; missing values never join the series.");
  }
  if (
    evaluations.some(
      (record) =>
        record.evaluationSetSHA256 !== first.evaluationSetSHA256 ||
        record.metricName !== first.metricName ||
        record.metricDirection !== first.metricDirection,
    )
  ) {
    return insufficient("Monitored evaluations use different evaluation sets or metrics and form no series.");
  }
  const points = evaluations.map((record) => ({
    at: record.evaluatedAt,
    value: record.metric.status === "measured" ? record.metric.value : 0,
  }));
  return detectSeasonality({ points, seasonLength: input.policy.seasonLength, threshold: input.threshold });
}

export interface DriftDecisionSupport {
  /** The retraining assessment, exactly as `assessRetrainingFromMonitoring` computes it. */
  readonly assessment: RetrainingAssessment;
  /** Interpretation aid stored beside the decision; never a trigger. */
  readonly seasonality: SeasonalityAssessment;
}

/**
 * The drift decision and its seasonality context, computed independently:
 * the seasonality result cannot change the assessment in either direction.
 */
export function driftDecisionSupportFromMonitoring(input: {
  policy: RetrainingPolicy | null;
  records: readonly ModelEvaluationRecord[];
  artifactId: string;
  threshold?: number;
}): DriftDecisionSupport {
  return {
    assessment: assessRetrainingFromMonitoring(input),
    seasonality: detectSeasonalityFromMonitoring(input),
  };
}
