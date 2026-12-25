/**
 * Deployed-model monitoring and the approved retrain-replace chain
 * (specs/model-lab-lifecycle-rows-1614-1616.md, row 1614 completion slice).
 * Pure: monitoring records are validated facts the caller measured, drift
 * decisions read them, and the chain trains a candidate with the existing
 * in-process classical trainer (row 1616) only behind an explicit approval
 * flag. Replacement happens only through the unchanged row 1615 held-out
 * gate; this module performs no IO and owns no mutable state.
 */
import { z } from "zod";
import {
  evaluateClassicalOnSet,
  trainClassicalModel,
  type ClassicalAlgorithm,
  type ClassicalDataset,
  type ClassicalExport,
  type ClassicalTask,
} from "./classicalMlRow1616.js";
import {
  assessRetraining,
  type RetrainingAssessment,
  type RetrainingPolicy,
} from "./driftRetrainingRow1614.js";
import {
  promoteToActive,
  projectRegistryStages,
  registryMeasurementSchema,
  rollbackToArtifact,
  type PromotionDecision,
  type RegistryExperiment,
  type RegistryStageRecord,
} from "./modelRegistryRow1615.js";
import {
  lineageFromClassicalRun,
  type RegistryLineageRecord,
} from "./registryLineageRow1615.js";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const id = z.string().min(1).max(256);

/** Upper bound for the numeric sample an evaluation record carries for PSI. */
export const EVALUATION_MAX_NUMERIC_SAMPLES = 1_000;

/** One measured evaluation of one model version against one versioned evaluation set. */
export const modelEvaluationRecordSchema = z.strictObject({
  format: z.literal("orvlet.model-evaluation"),
  version: z.literal(1),
  id: z.string().uuid(),
  artifactId: id,
  lineId: id,
  evaluationSetSHA256: sha256,
  evaluationSetVersion: z.string().min(1).max(128),
  metricName: z.string().min(1).max(128),
  metricDirection: z.enum(["lower", "higher"]),
  metric: registryMeasurementSchema,
  /** Bounded numeric sample observed during evaluation (predictions or scores); the PSI input. */
  numericSamples: z.array(z.number().finite()).max(EVALUATION_MAX_NUMERIC_SAMPLES).readonly(),
  evaluatedAt: z.number().int().positive(),
  /**
   * Who measured the value. Absent means caller-supplied (records written before the local
   * retrain wiring). `main-measured` is set only by Main's own adapter set evaluation; Main refuses
   * a recorded evaluation that claims it.
   */
  provenance: z.enum(["caller-supplied", "main-measured"]).optional(),
});
export type ModelEvaluationRecord = z.infer<typeof modelEvaluationRecordSchema>;

/** Evaluation records of one artifact, oldest first. */
export function evaluationsForArtifact(
  records: readonly ModelEvaluationRecord[],
  artifactId: string,
): ModelEvaluationRecord[] {
  return records
    .filter((record) => record.artifactId === artifactId)
    .sort((a, b) => a.evaluatedAt - b.evaluatedAt);
}

/**
 * Drift assessment read from monitoring: the artifact's earliest evaluation
 * is the baseline, its latest is current. Incomparable records (different
 * evaluation set, metric or direction) report insufficient-data instead of
 * subtracting numbers that do not describe the same held-out set.
 */
export function assessRetrainingFromMonitoring(input: {
  policy: RetrainingPolicy | null;
  records: readonly ModelEvaluationRecord[];
  artifactId: string;
}): RetrainingAssessment {
  const evaluations = evaluationsForArtifact(input.records, input.artifactId);
  if (evaluations.length < 2) {
    return {
      status: "insufficient-data",
      reason: "Drift monitoring needs a baseline and a later evaluation of the same model version.",
    };
  }
  const baseline = evaluations[0]!;
  const current = evaluations[evaluations.length - 1]!;
  if (baseline.metric.status === "missing" || current.metric.status === "missing") {
    return { status: "insufficient-data", reason: "A monitored metric is missing; missing is never drift." };
  }
  if (
    baseline.evaluationSetSHA256 !== current.evaluationSetSHA256 ||
    baseline.metricName !== current.metricName ||
    baseline.metricDirection !== current.metricDirection
  ) {
    return {
      status: "insufficient-data",
      reason: "Monitored evaluations use different evaluation sets or metrics and cannot be compared.",
    };
  }
  return assessRetraining({
    policy: input.policy,
    baselineSamples: baseline.numericSamples,
    currentSamples: current.numericSamples,
    baselineMetric: baseline.metric.value,
    currentMetric: current.metric.value,
    metricDirection: baseline.metricDirection,
  });
}

export type RetrainReplaceResult =
  /** Refused before any training (approval, decision, incumbent or evaluation input). */
  | { status: "refused"; reason: string }
  /** The classical trainer refused the refreshed data; the incumbent is untouched. */
  | { status: "candidate-refused"; reason: string }
  /** Candidate trained and evaluated, but the held-out gate kept the incumbent. */
  | {
      status: "incumbent-kept";
      reason: string;
      candidateArtifact: ClassicalExport;
      candidateExperiment: RegistryExperiment;
      /** Lineage minted from the candidate's real run (row 1615), kept either way. */
      candidateLineage: RegistryLineageRecord;
      evaluations: readonly ModelEvaluationRecord[];
    }
  /** Gate pass: append `stageRecords` (and `evaluations`) to the lifecycle store to replace. */
  | {
      status: "replaced";
      candidateArtifact: ClassicalExport;
      candidateExperiment: RegistryExperiment;
      /** Lineage minted from the candidate's real run (row 1615); store it with the stage records. */
      candidateLineage: RegistryLineageRecord;
      evaluations: readonly ModelEvaluationRecord[];
      stageRecords: RegistryStageRecord[];
    };

/**
 * The approved-run → candidate → held-out gate → replace chain. Training
 * happens only when `approved` is true and the stored drift assessment is
 * `propose-retraining`; there is no automatic path. Candidate and incumbent
 * are both re-evaluated on the same versioned held-out set through their
 * reloaded artifacts, so the row 1615 gate compares like with like.
 */
export function runApprovedRetraining(input: {
  /** Explicit user approval for this single run; false refuses before any training. */
  approved: boolean;
  assessment: RetrainingAssessment;
  experiments: readonly RegistryExperiment[];
  records: readonly RegistryStageRecord[];
  incumbentArtifactId: string;
  incumbentArtifact: ClassicalExport;
  candidateArtifactId: string;
  candidateJobId: string;
  task: ClassicalTask;
  algorithm: ClassicalAlgorithm;
  refreshedDataset: ClassicalDataset;
  seed: number;
  evaluationSet: { rows: readonly (readonly number[])[]; targets: readonly number[] };
  evaluationSetSHA256: string;
  evaluationSetVersion: string;
  /** Caller-generated ids for the two monitoring records this run produces. */
  incumbentEvaluationId: string;
  candidateEvaluationId: string;
  /** Allowed candidate regression in metric units for the promotion gate. */
  tolerance: number;
  at: number;
}): RetrainReplaceResult {
  if (!input.approved) {
    return { status: "refused", reason: "Retraining requires explicit approval; nothing was trained." };
  }
  if (input.assessment.status !== "propose-retraining") {
    return {
      status: "refused",
      reason: `Drift assessment is "${input.assessment.status}", not a retraining proposal; nothing was trained.`,
    };
  }
  if (!sha256.safeParse(input.evaluationSetSHA256).success) {
    return { status: "refused", reason: "The versioned evaluation set needs a SHA-256 identity." };
  }
  const incumbent = input.experiments.find((e) => e.artifactId === input.incumbentArtifactId);
  if (!incumbent) return { status: "refused", reason: "Incumbent artifact is not in the registry." };
  const stages = projectRegistryStages(input.experiments, input.records);
  if (stages.get(incumbent.artifactId) !== "active") {
    return { status: "refused", reason: "Incumbent is not the deployed (active) artifact on its line." };
  }
  if (input.experiments.some((e) => e.artifactId === input.candidateArtifactId)) {
    return { status: "refused", reason: "Candidate artifact id is already in the registry." };
  }

  const trained = trainClassicalModel({
    task: input.task,
    algorithm: input.algorithm,
    dataset: input.refreshedDataset,
    seed: input.seed,
  });
  if (trained.status === "refused") return { status: "candidate-refused", reason: trained.reason };

  const candidateEval = evaluateClassicalOnSet(
    trained.artifact,
    input.evaluationSet.rows,
    input.evaluationSet.targets,
  );
  const incumbentEval = evaluateClassicalOnSet(
    input.incumbentArtifact,
    input.evaluationSet.rows,
    input.evaluationSet.targets,
  );
  if (!candidateEval || !incumbentEval) {
    return { status: "refused", reason: "The versioned evaluation set could not be scored for both artifacts." };
  }
  if (
    candidateEval.metricName !== incumbentEval.metricName ||
    candidateEval.metricDirection !== incumbentEval.metricDirection
  ) {
    return { status: "refused", reason: "Candidate and incumbent report different evaluation metrics." };
  }

  const numericSamples = input.evaluationSet.targets.slice(0, EVALUATION_MAX_NUMERIC_SAMPLES);
  const evaluations = [
    modelEvaluationRecordSchema.parse({
      format: "orvlet.model-evaluation",
      version: 1,
      id: input.incumbentEvaluationId,
      artifactId: incumbent.artifactId,
      lineId: incumbent.lineId,
      evaluationSetSHA256: input.evaluationSetSHA256,
      evaluationSetVersion: input.evaluationSetVersion,
      metricName: incumbentEval.metricName,
      metricDirection: incumbentEval.metricDirection,
      metric: { status: "measured", value: incumbentEval.value },
      numericSamples,
      evaluatedAt: input.at,
    }),
    modelEvaluationRecordSchema.parse({
      format: "orvlet.model-evaluation",
      version: 1,
      id: input.candidateEvaluationId,
      artifactId: input.candidateArtifactId,
      lineId: incumbent.lineId,
      evaluationSetSHA256: input.evaluationSetSHA256,
      evaluationSetVersion: input.evaluationSetVersion,
      metricName: candidateEval.metricName,
      metricDirection: candidateEval.metricDirection,
      metric: { status: "measured", value: candidateEval.value },
      numericSamples,
      evaluatedAt: input.at,
    }),
  ];

  // The candidate's registry entry is minted from its real run (row 1615 lineage):
  // the refreshed rows, the trainer's export and this run's versioned-set scoring.
  const minted = lineageFromClassicalRun({
    jobId: input.candidateJobId,
    artifactId: input.candidateArtifactId,
    lineId: incumbent.lineId,
    baseModel: incumbent.baseModel,
    dataset: input.refreshedDataset,
    trained,
    evaluation: candidateEval,
    evaluationSetSHA256: input.evaluationSetSHA256,
    evaluationIds: [input.candidateEvaluationId],
    at: input.at,
  });
  if (minted.status === "refused") return { status: "refused", reason: minted.reason };
  const candidateLineage = minted.lineage;
  const candidateExperiment = candidateLineage.experiment;
  // The gate compares both artifacts on this run's versioned evaluation set,
  // so the incumbent enters it with its freshly monitored metric, not the
  // metric recorded when it was originally trained.
  const incumbentOnEvalSet: RegistryExperiment = {
    ...incumbent,
    evaluationSetSHA256: input.evaluationSetSHA256,
    metricName: incumbentEval.metricName,
    metric: { status: "measured", value: incumbentEval.value },
    metricDirection: incumbentEval.metricDirection,
  };
  const gateExperiments = [
    ...input.experiments.filter((e) => e.artifactId !== incumbent.artifactId),
    incumbentOnEvalSet,
    candidateExperiment,
  ];
  const gate = promoteToActive({
    experiments: gateExperiments,
    records: input.records,
    candidateArtifactId: input.candidateArtifactId,
    at: input.at,
    tolerance: input.tolerance,
  });
  if (gate.status === "refused") {
    return {
      status: "incumbent-kept",
      reason: gate.reason,
      candidateArtifact: trained.artifact,
      candidateExperiment,
      candidateLineage,
      evaluations,
    };
  }
  return {
    status: "replaced",
    candidateArtifact: trained.artifact,
    candidateExperiment,
    candidateLineage,
    evaluations,
    stageRecords: gate.records,
  };
}

/** Roll a replaced line back to its retired incumbent; delegates to the row 1615 registry gate. */
export function rollbackReplacement(input: {
  experiments: readonly RegistryExperiment[];
  records: readonly RegistryStageRecord[];
  artifactId: string;
  at: number;
}): PromotionDecision {
  return rollbackToArtifact(input);
}
