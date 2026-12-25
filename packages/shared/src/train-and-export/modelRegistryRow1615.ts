/**
 * Model registry projection, experiment comparison and promotion gates
 * (specs/model-lab-lifecycle-rows-1614-1616.md, row 1615). Pure: registry
 * state is a projection over immutable job/artifact records supplied by the
 * caller; transitions append records and never delete artifacts.
 */
import { z } from "zod";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const id = z.string().min(1).max(256);

/** A measured value, or an explicit missing state. Missing is never zero. */
export const registryMeasurementSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("measured"), value: z.number().finite() }),
  z.strictObject({ status: z.literal("missing"), reason: z.string().min(1).max(512) }),
]);
export type RegistryMeasurement = z.infer<typeof registryMeasurementSchema>;

/** One immutable experiment/artifact record the registry projects over. */
export const registryExperimentSchema = z.strictObject({
  artifactId: id,
  /** Registry line: artifacts competing for the same active slot share a line. */
  lineId: id,
  jobId: id,
  datasetSHA256: sha256,
  baseModel: z.string().min(1).max(512),
  recipe: z.string().min(1).max(512),
  seed: z.number().int().nonnegative(),
  evaluationSetSHA256: sha256,
  metricName: z.string().min(1).max(128),
  metric: registryMeasurementSchema,
  /** Lower is better for losses; declared per metric, never guessed. */
  metricDirection: z.enum(["lower", "higher"]),
  cost: z.strictObject({
    elapsedSeconds: registryMeasurementSchema,
    peakMemoryBytes: registryMeasurementSchema,
  }),
  outputSamples: z.array(z.string().max(4096)).max(16),
  createdAt: z.number().int().positive(),
});
export type RegistryExperiment = z.infer<typeof registryExperimentSchema>;

export const registryStageSchema = z.enum(["candidate", "approved", "active", "retired"]);
export type RegistryStage = z.infer<typeof registryStageSchema>;

/** Append-only stage record. Rollback and demotion add records; none are removed. */
export const registryStageRecordSchema = z.strictObject({
  artifactId: id,
  stage: registryStageSchema,
  at: z.number().int().positive(),
  reason: z.string().min(1).max(512),
});
export type RegistryStageRecord = z.infer<typeof registryStageRecordSchema>;

/** Current stage per artifact: the latest record wins; unrecorded artifacts are candidates. */
export function projectRegistryStages(
  experiments: readonly RegistryExperiment[],
  records: readonly RegistryStageRecord[],
): ReadonlyMap<string, RegistryStage> {
  const stages = new Map<string, RegistryStage>();
  for (const experiment of experiments) stages.set(experiment.artifactId, "candidate");
  for (const record of [...records].sort((a, b) => a.at - b.at)) {
    if (stages.has(record.artifactId)) stages.set(record.artifactId, record.stage);
  }
  return stages;
}

export type ExperimentComparison =
  | { status: "comparable"; winnerArtifactId: string | null; delta: number }
  | { status: "incomparable"; reason: string };

/** Side-by-side comparison; a winner exists only for same-metric, same-evaluation-set pairs. */
export function compareExperiments(a: RegistryExperiment, b: RegistryExperiment): ExperimentComparison {
  if (a.metricName !== b.metricName) return { status: "incomparable", reason: "Different metric names." };
  if (a.evaluationSetSHA256 !== b.evaluationSetSHA256) {
    return { status: "incomparable", reason: "Different evaluation sets." };
  }
  if (a.metricDirection !== b.metricDirection) {
    return { status: "incomparable", reason: "Different metric directions." };
  }
  if (a.metric.status === "missing" || b.metric.status === "missing") {
    return { status: "incomparable", reason: "A metric is missing; missing is never ranked as zero." };
  }
  const delta = a.metric.value - b.metric.value;
  if (delta === 0) return { status: "comparable", winnerArtifactId: null, delta: 0 };
  const aWins = a.metricDirection === "lower" ? delta < 0 : delta > 0;
  return { status: "comparable", winnerArtifactId: aWins ? a.artifactId : b.artifactId, delta };
}

export type PromotionDecision =
  | { status: "approved"; records: RegistryStageRecord[] }
  | { status: "refused"; reason: string };

/**
 * Promote a candidate to active on its line. Requires a held-out gate pass
 * against the incumbent (when one is active): comparable, measured, and no
 * regression beyond the explicit tolerance. The previous active artifact is
 * retired in the same transition, never deleted.
 */
export function promoteToActive(input: {
  experiments: readonly RegistryExperiment[];
  records: readonly RegistryStageRecord[];
  candidateArtifactId: string;
  at: number;
  /** Allowed regression in metric units; 0 means the candidate must not regress at all. */
  tolerance: number;
}): PromotionDecision {
  const candidate = input.experiments.find((e) => e.artifactId === input.candidateArtifactId);
  if (!candidate) return { status: "refused", reason: "Candidate artifact is not in the registry." };
  if (!Number.isFinite(input.tolerance) || input.tolerance < 0) {
    return { status: "refused", reason: "Promotion tolerance must be a finite non-negative number." };
  }
  const stages = projectRegistryStages(input.experiments, input.records);
  const stage = stages.get(candidate.artifactId);
  if (stage !== "candidate" && stage !== "approved") {
    return { status: "refused", reason: `Only a candidate or approved artifact can be promoted (current: ${stage}).` };
  }
  const incumbent = input.experiments.find(
    (e) => e.lineId === candidate.lineId && e.artifactId !== candidate.artifactId && stages.get(e.artifactId) === "active",
  );
  const records: RegistryStageRecord[] = [];
  if (incumbent) {
    const comparison = compareExperiments(candidate, incumbent);
    if (comparison.status === "incomparable") return { status: "refused", reason: comparison.reason };
    // comparable implies both metrics measured, so values are present
    const regression =
      candidate.metricDirection === "lower"
        ? (candidate.metric as { value: number }).value - (incumbent.metric as { value: number }).value
        : (incumbent.metric as { value: number }).value - (candidate.metric as { value: number }).value;
    if (regression > input.tolerance) {
      return { status: "refused", reason: "Candidate regresses on the held-out metric beyond tolerance." };
    }
    records.push({ artifactId: incumbent.artifactId, stage: "retired", at: input.at, reason: "Replaced by promoted candidate." });
  } else if (candidate.metric.status === "missing") {
    return { status: "refused", reason: "Candidate has no held-out metric; missing is never promoted." };
  }
  records.push({ artifactId: candidate.artifactId, stage: "active", at: input.at, reason: "Promoted after held-out gate." });
  return { status: "approved", records };
}

export type CanaryAssessment =
  | { status: "pass"; regression: number }
  | { status: "fail"; regression: number; reason: string }
  | { status: "incomparable"; reason: string };

/**
 * Canary comparison of a candidate against the line's active artifact
 * (row 1614): the same held-out gate as promotion, reported without
 * changing any stage. A line with no active artifact has nothing to
 * canary against and reports incomparable rather than a free pass.
 */
export function assessCanary(input: {
  experiments: readonly RegistryExperiment[];
  records: readonly RegistryStageRecord[];
  candidateArtifactId: string;
  /** Allowed regression in metric units; 0 means the candidate must not regress at all. */
  tolerance: number;
}): CanaryAssessment {
  const candidate = input.experiments.find((e) => e.artifactId === input.candidateArtifactId);
  if (!candidate) return { status: "incomparable", reason: "Candidate artifact is not in the registry." };
  if (!Number.isFinite(input.tolerance) || input.tolerance < 0) {
    return { status: "incomparable", reason: "Canary tolerance must be a finite non-negative number." };
  }
  const stages = projectRegistryStages(input.experiments, input.records);
  const incumbent = input.experiments.find(
    (e) => e.lineId === candidate.lineId && e.artifactId !== candidate.artifactId && stages.get(e.artifactId) === "active",
  );
  if (!incumbent) return { status: "incomparable", reason: "No active artifact on this line to canary against." };
  const comparison = compareExperiments(candidate, incumbent);
  if (comparison.status === "incomparable") return { status: "incomparable", reason: comparison.reason };
  const regression =
    candidate.metricDirection === "lower"
      ? (candidate.metric as { value: number }).value - (incumbent.metric as { value: number }).value
      : (incumbent.metric as { value: number }).value - (candidate.metric as { value: number }).value;
  return regression > input.tolerance
    ? { status: "fail", regression, reason: "Candidate regresses on the held-out metric beyond the canary tolerance." }
    : { status: "pass", regression };
}

export type DemotionDecision =
  | { status: "demoted"; regression: number; restoredArtifactId: string | null; records: RegistryStageRecord[] }
  | { status: "refused"; reason: string };

/** The most recently active retired artifact on a line (its prior champion), if one exists. */
function priorChampion(
  experiments: readonly RegistryExperiment[],
  records: readonly RegistryStageRecord[],
  stages: ReadonlyMap<string, RegistryStage>,
  lineId: string,
  exceptArtifactId: string,
): RegistryExperiment | null {
  let best: { experiment: RegistryExperiment; lastActiveAt: number } | null = null;
  for (const experiment of experiments) {
    if (experiment.lineId !== lineId || experiment.artifactId === exceptArtifactId) continue;
    if (stages.get(experiment.artifactId) !== "retired") continue;
    const activeAts = records
      .filter((record) => record.artifactId === experiment.artifactId && record.stage === "active")
      .map((record) => record.at);
    if (activeAts.length === 0) continue;
    const lastActiveAt = Math.max(...activeAts);
    if (!best || lastActiveAt > best.lastActiveAt) best = { experiment, lastActiveAt };
  }
  return best?.experiment ?? null;
}

/**
 * Demote the line's champion on measured regression (row 1615 completion):
 * the evidence-gated counterpart to rollback. The fresh measurement (the
 * newest monitoring evaluation of the same artifact) must share metric
 * name, evaluation-set hash and direction with the champion's recorded
 * held-out metric, both must be measured, and the regression must exceed
 * the caller's explicit bound. On demotion the champion is retired, never
 * deleted, and the prior champion is re-activated in the same transition
 * when one exists; otherwise the line is left vacant. Anything else
 * refuses and changes nothing — a demoted champion stays restorable
 * through `rollbackToArtifact`.
 */
export function demoteActiveOnRegression(input: {
  experiments: readonly RegistryExperiment[];
  records: readonly RegistryStageRecord[];
  artifactId: string;
  at: number;
  freshMetricName: string;
  freshEvaluationSetSHA256: string;
  freshMetricDirection: "lower" | "higher";
  freshMetric: RegistryMeasurement;
  /** Regression in metric units the fresh value must exceed before demotion. */
  maxRegression: number;
}): DemotionDecision {
  const champion = input.experiments.find((e) => e.artifactId === input.artifactId);
  if (!champion) return { status: "refused", reason: "Demotion target is not in the registry." };
  if (!Number.isFinite(input.maxRegression) || input.maxRegression < 0) {
    return { status: "refused", reason: "Demotion regression bound must be a finite non-negative number." };
  }
  const stages = projectRegistryStages(input.experiments, input.records);
  if (stages.get(champion.artifactId) !== "active") {
    return { status: "refused", reason: "Only the line's active artifact can be demoted." };
  }
  if (input.freshMetricName !== champion.metricName) {
    return { status: "refused", reason: "Fresh metric uses a different metric name; demotion needs comparable evidence." };
  }
  if (input.freshEvaluationSetSHA256 !== champion.evaluationSetSHA256) {
    return { status: "refused", reason: "Fresh metric uses a different evaluation set; demotion needs comparable evidence." };
  }
  if (input.freshMetricDirection !== champion.metricDirection) {
    return { status: "refused", reason: "Fresh metric uses a different metric direction; demotion needs comparable evidence." };
  }
  if (champion.metric.status === "missing" || input.freshMetric.status === "missing") {
    return { status: "refused", reason: "A metric is missing; missing evidence never demotes a champion." };
  }
  const regression =
    champion.metricDirection === "lower"
      ? input.freshMetric.value - champion.metric.value
      : champion.metric.value - input.freshMetric.value;
  if (regression <= input.maxRegression) {
    return { status: "refused", reason: "Fresh metric does not regress beyond the demotion bound; the champion stays active." };
  }
  const prior = priorChampion(input.experiments, input.records, stages, champion.lineId, champion.artifactId);
  const records: RegistryStageRecord[] = [
    {
      artifactId: champion.artifactId,
      stage: "retired",
      at: input.at,
      reason: `Demoted: fresh ${champion.metricName} regressed by ${regression} beyond the demotion bound.`,
    },
  ];
  if (prior) {
    records.push({ artifactId: prior.artifactId, stage: "active", at: input.at, reason: "Prior champion restored after demotion." });
  }
  return { status: "demoted", regression, restoredArtifactId: prior?.artifactId ?? null, records };
}

/** Roll back a line to a retired artifact; the current active artifact is retired, not deleted. */
export function rollbackToArtifact(input: {
  experiments: readonly RegistryExperiment[];
  records: readonly RegistryStageRecord[];
  artifactId: string;
  at: number;
}): PromotionDecision {
  const target = input.experiments.find((e) => e.artifactId === input.artifactId);
  if (!target) return { status: "refused", reason: "Rollback target is not in the registry." };
  const stages = projectRegistryStages(input.experiments, input.records);
  if (stages.get(target.artifactId) !== "retired") {
    return { status: "refused", reason: "Rollback target must be a retired artifact on the line." };
  }
  const records: RegistryStageRecord[] = [];
  const incumbent = input.experiments.find(
    (e) => e.lineId === target.lineId && e.artifactId !== target.artifactId && stages.get(e.artifactId) === "active",
  );
  if (incumbent) {
    records.push({ artifactId: incumbent.artifactId, stage: "retired", at: input.at, reason: "Rolled back." });
  }
  records.push({ artifactId: target.artifactId, stage: "active", at: input.at, reason: "Rollback target re-activated." });
  return { status: "approved", records };
}
