/**
 * Drift measurement and retraining proposals (specs/model-lab-lifecycle-rows-1614-1616.md,
 * row 1614). Pure and proposal-only: inputs are versioned evaluation sets and
 * user-approved samples supplied by the caller. Nothing here collects data,
 * starts a job or replaces a model.
 */
import { z } from "zod";

export type DriftMeasurement =
  | { status: "measured"; psi: number }
  | { status: "insufficient-data"; reason: string };

const MIN_SAMPLES = 20;
const BINS = 10;
const EPSILON = 1e-4;

/**
 * Population stability index between a baseline and a current numeric sample,
 * binned on baseline quantiles. Degenerate input reports insufficient-data.
 */
export function populationStabilityIndex(
  baseline: readonly number[],
  current: readonly number[],
): DriftMeasurement {
  const clean = (values: readonly number[]) => values.filter((v) => Number.isFinite(v));
  const base = clean(baseline);
  const curr = clean(current);
  if (base.length < MIN_SAMPLES || curr.length < MIN_SAMPLES) {
    return { status: "insufficient-data", reason: `Drift needs at least ${MIN_SAMPLES} finite samples per side.` };
  }
  const sorted = [...base].sort((a, b) => a - b);
  const edges: number[] = [];
  for (let i = 1; i < BINS; i += 1) {
    const edge = sorted[Math.floor((i / BINS) * sorted.length)]!;
    if (edges.length === 0 || edge > edges[edges.length - 1]!) edges.push(edge);
  }
  if (edges.length < 2) {
    return { status: "insufficient-data", reason: "Baseline distribution is degenerate (too few distinct values)." };
  }
  const binOf = (value: number) => {
    let bin = 0;
    while (bin < edges.length && value >= edges[bin]!) bin += 1;
    return bin;
  };
  const counts = (values: readonly number[]) => {
    const result = Array.from({ length: edges.length + 1 }, () => 0);
    for (const value of values) result[binOf(value)]! += 1;
    return result;
  };
  const baseCounts = counts(base);
  const currCounts = counts(curr);
  let psi = 0;
  for (let i = 0; i < baseCounts.length; i += 1) {
    const baseShare = Math.max(baseCounts[i]! / base.length, EPSILON);
    const currShare = Math.max(currCounts[i]! / curr.length, EPSILON);
    psi += (currShare - baseShare) * Math.log(currShare / baseShare);
  }
  return { status: "measured", psi };
}

/** Explicit user policy; without one no proposal is ever produced. */
export const retrainingPolicySchema = z.strictObject({
  maxPsi: z.number().finite().positive(),
  /** Allowed held-out metric regression versus the recorded baseline, in metric units. */
  maxMetricRegression: z.number().finite().nonnegative(),
  dataScope: z.string().min(1).max(512),
  maxComputeSeconds: z.number().int().positive(),
  /** Optional data-refresh cadence in days; absent means refresh timing is manual only. */
  dataRefreshCadenceDays: z.number().int().positive().max(3650).optional(),
  /** Optional season length (in samples) the evaluation sets are aligned to; recorded, never inferred. */
  seasonLength: z.number().int().positive().max(10_000).optional(),
});
export type RetrainingPolicy = z.infer<typeof retrainingPolicySchema>;

export type DataRefreshStatus =
  | { status: "no-cadence"; reason: string }
  | { status: "due"; dueAt: number }
  | { status: "not-due"; dueAt: number };

/**
 * Whether a data refresh is due under the policy's explicit cadence. Pure
 * calendar arithmetic over caller-supplied times; nothing is scheduled.
 */
export function dataRefreshDue(input: {
  policy: RetrainingPolicy | null;
  lastRefreshAt: number | null;
  now: number;
}): DataRefreshStatus {
  if (!input.policy?.dataRefreshCadenceDays) {
    return { status: "no-cadence", reason: "No data-refresh cadence in the policy; refresh timing is manual." };
  }
  if (input.lastRefreshAt === null || !Number.isFinite(input.lastRefreshAt) || !Number.isFinite(input.now)) {
    return { status: "due", dueAt: input.now };
  }
  const dueAt = input.lastRefreshAt + input.policy.dataRefreshCadenceDays * 86_400_000;
  return input.now >= dueAt ? { status: "due", dueAt } : { status: "not-due", dueAt };
}

export type RetrainingAssessment =
  | { status: "no-policy"; reason: string }
  | { status: "insufficient-data"; reason: string }
  | { status: "within-policy"; psi: number; metricRegression: number }
  | {
      status: "propose-retraining";
      psi: number;
      metricRegression: number;
      triggers: readonly ("drift" | "metric-regression")[];
      /** Decision record only; an approved run is created by the training owners. */
      proposal: {
        dataScope: string;
        maxComputeSeconds: number;
        dataRefreshCadenceDays: number | null;
        seasonLength: number | null;
        requiresExplicitApproval: true;
      };
    };

/**
 * Assess a deployed artifact against its baseline. `metricDirection` and both
 * metric values describe the same held-out evaluation set (baseline record vs
 * fresh user-approved evaluation); incomparable metrics are the caller's
 * schema responsibility and are not guessed here.
 */
export function assessRetraining(input: {
  policy: RetrainingPolicy | null;
  baselineSamples: readonly number[];
  currentSamples: readonly number[];
  baselineMetric: number;
  currentMetric: number;
  metricDirection: "lower" | "higher";
}): RetrainingAssessment {
  if (!input.policy) {
    return { status: "no-policy", reason: "No explicit retraining policy; thresholds require user policy." };
  }
  if (!Number.isFinite(input.baselineMetric) || !Number.isFinite(input.currentMetric)) {
    return { status: "insufficient-data", reason: "Held-out metrics must be finite measured values." };
  }
  const drift = populationStabilityIndex(input.baselineSamples, input.currentSamples);
  if (drift.status === "insufficient-data") return { status: "insufficient-data", reason: drift.reason };
  const metricRegression =
    input.metricDirection === "lower"
      ? input.currentMetric - input.baselineMetric
      : input.baselineMetric - input.currentMetric;
  const triggers: ("drift" | "metric-regression")[] = [];
  if (drift.psi > input.policy.maxPsi) triggers.push("drift");
  if (metricRegression > input.policy.maxMetricRegression) triggers.push("metric-regression");
  if (triggers.length === 0) {
    return { status: "within-policy", psi: drift.psi, metricRegression };
  }
  return {
    status: "propose-retraining",
    psi: drift.psi,
    metricRegression,
    triggers,
    proposal: {
      dataScope: input.policy.dataScope,
      maxComputeSeconds: input.policy.maxComputeSeconds,
      dataRefreshCadenceDays: input.policy.dataRefreshCadenceDays ?? null,
      seasonLength: input.policy.seasonLength ?? null,
      requiresExplicitApproval: true,
    },
  };
}
