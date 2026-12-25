/**
 * External training-process handoff for drift retraining (specs/model-lab-lifecycle-rows-1614-1616.md,
 * "External training-process handoff", row 1614). Pure and trainer-agnostic: a plan binds one stored
 * drift decision to one future run on an existing training owner (local fine-tuning, an external
 * provider, or an SSH runner), and completion brings that run's measured candidate back through the
 * unchanged row 1615 held-out gate. Nothing here starts, polls or cancels a job, picks a trainer,
 * performs IO or owns mutable state.
 */
import { z } from "zod";
import {
  promoteToActive,
  projectRegistryStages,
  type RegistryExperiment,
  type RegistryStageRecord,
} from "./modelRegistryRow1615.js";
import type { DriftDecisionRecord } from "./modelLabLifecyclePersistenceRows1614-1615.js";
import type { ModelEvaluationRecord } from "./retrainReplaceChainRow1614.js";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const id = z.string().min(1).max(256);

/** Existing training owners a plan may name; the caller runs the chosen owner's own flow. */
export const EXTERNAL_RETRAIN_TRAINERS = [
  "local-fine-tune",
  "external-provider",
  "ssh-runner",
] as const;
export type ExternalRetrainTrainer = (typeof EXTERNAL_RETRAIN_TRAINERS)[number];

/**
 * One approved handoff from a drift decision to a future external/local run. A plan is a record,
 * not a job: it binds the identities completion will check, so a candidate trained on other data
 * or scored on another evaluation set can never complete it.
 */
export const externalRetrainPlanSchema = z.strictObject({
  format: z.literal("orvlet.external-retrain-plan"),
  version: z.literal(1),
  id: z.string().uuid(),
  createdAt: z.number().int().positive(),
  /** The stored drift decision whose `propose-retraining` assessment justified this run. */
  decisionId: z.string().uuid(),
  trainer: z.enum(EXTERNAL_RETRAIN_TRAINERS),
  incumbentArtifactId: id,
  lineId: id,
  candidateArtifactId: id,
  candidateJobId: id,
  /** SHA-256 of the refreshed dataset the candidate must be trained on. */
  datasetSHA256: sha256,
  /** Copied from the decision's proposal; the data the user approved for this run. */
  dataScope: z.string().min(1).max(512),
  evaluationSetSHA256: sha256,
  evaluationSetVersion: z.string().min(1).max(128),
  metricName: z.string().min(1).max(128),
  metricDirection: z.enum(["lower", "higher"]),
  /** Planned compute budget in seconds; never above the proposal's `maxComputeSeconds`. */
  maxComputeSeconds: z.number().int().positive(),
  /** Allowed candidate regression in metric units for the completion gate. */
  tolerance: z.number().finite().nonnegative(),
  requiresExplicitApproval: z.literal(true),
});
export type ExternalRetrainPlan = z.infer<typeof externalRetrainPlanSchema>;

export type ExternalRetrainPlanResult =
  | { status: "planned"; plan: ExternalRetrainPlan }
  | { status: "refused"; reason: string };

/**
 * Mint a plan from a stored drift decision. Refuses before any record exists unless approval is
 * explicit, the decision proposes retraining, the incumbent is deployed (active), the candidate
 * ids are unused, and the planned budget stays within the proposal's compute budget.
 */
export function planExternalRetrainingRun(input: {
  /** Explicit user approval for this single run; false refuses before any record exists. */
  approved: boolean;
  decision: DriftDecisionRecord;
  experiments: readonly RegistryExperiment[];
  records: readonly RegistryStageRecord[];
  planId: string;
  trainer: ExternalRetrainTrainer;
  incumbentArtifactId: string;
  candidateArtifactId: string;
  candidateJobId: string;
  datasetSHA256: string;
  evaluationSetSHA256: string;
  evaluationSetVersion: string;
  metricName: string;
  metricDirection: "lower" | "higher";
  maxComputeSeconds: number;
  tolerance: number;
  at: number;
}): ExternalRetrainPlanResult {
  if (!input.approved) {
    return {
      status: "refused",
      reason: "Retraining requires explicit approval; no plan was recorded.",
    };
  }
  const assessment = input.decision.assessment;
  if (assessment.status !== "propose-retraining") {
    return {
      status: "refused",
      reason: `Drift assessment is "${assessment.status}", not a retraining proposal; no plan was recorded.`,
    };
  }
  if (
    !sha256.safeParse(input.datasetSHA256).success ||
    !sha256.safeParse(input.evaluationSetSHA256).success
  ) {
    return {
      status: "refused",
      reason: "The refreshed dataset and versioned evaluation set need SHA-256 identities.",
    };
  }
  if (!Number.isFinite(input.tolerance) || input.tolerance < 0) {
    return { status: "refused", reason: "Gate tolerance must be a finite non-negative number." };
  }
  if (
    !Number.isInteger(input.maxComputeSeconds) ||
    input.maxComputeSeconds <= 0 ||
    input.maxComputeSeconds > assessment.proposal.maxComputeSeconds
  ) {
    return {
      status: "refused",
      reason: `Planned compute budget must be a positive number of seconds within the proposal budget (${assessment.proposal.maxComputeSeconds} s).`,
    };
  }
  const incumbent = input.experiments.find((e) => e.artifactId === input.incumbentArtifactId);
  if (!incumbent)
    return { status: "refused", reason: "Incumbent artifact is not in the registry." };
  const stages = projectRegistryStages(input.experiments, input.records);
  if (stages.get(incumbent.artifactId) !== "active") {
    return {
      status: "refused",
      reason: "Incumbent is not the deployed (active) artifact on its line.",
    };
  }
  if (input.experiments.some((e) => e.artifactId === input.candidateArtifactId)) {
    return { status: "refused", reason: "Candidate artifact id is already in the registry." };
  }
  if (input.experiments.some((e) => e.jobId === input.candidateJobId)) {
    return { status: "refused", reason: "Candidate job id is already in the registry." };
  }
  const parsed = externalRetrainPlanSchema.safeParse({
    format: "orvlet.external-retrain-plan",
    version: 1,
    id: input.planId,
    createdAt: input.at,
    decisionId: input.decision.id,
    trainer: input.trainer,
    incumbentArtifactId: incumbent.artifactId,
    lineId: incumbent.lineId,
    candidateArtifactId: input.candidateArtifactId,
    candidateJobId: input.candidateJobId,
    datasetSHA256: input.datasetSHA256,
    dataScope: assessment.proposal.dataScope,
    evaluationSetSHA256: input.evaluationSetSHA256,
    evaluationSetVersion: input.evaluationSetVersion,
    metricName: input.metricName,
    metricDirection: input.metricDirection,
    maxComputeSeconds: input.maxComputeSeconds,
    tolerance: input.tolerance,
    requiresExplicitApproval: true,
  });
  if (!parsed.success) {
    return {
      status: "refused",
      reason: `Retraining plan is invalid: ${parsed.error.issues[0]?.message ?? "unknown"}.`,
    };
  }
  return { status: "planned", plan: parsed.data };
}

export type ExternalRetrainCompletion =
  /** Refused before the gate (plan binding, incumbent or evaluation input); nothing changed. */
  | { status: "refused"; reason: string }
  /** Candidate measured on the plan's set, but the held-out gate kept the incumbent. */
  | { status: "incumbent-kept"; reason: string; evaluations: readonly ModelEvaluationRecord[] }
  /** Gate pass: append `stageRecords` (and `evaluations`) to the lifecycle store to replace. */
  | {
      status: "replaced";
      evaluations: readonly ModelEvaluationRecord[];
      stageRecords: RegistryStageRecord[];
    };

function evaluationMatchesPlan(
  evaluation: ModelEvaluationRecord,
  plan: ExternalRetrainPlan,
  artifactId: string,
): boolean {
  return (
    evaluation.artifactId === artifactId &&
    evaluation.lineId === plan.lineId &&
    evaluation.evaluationSetSHA256 === plan.evaluationSetSHA256 &&
    evaluation.evaluationSetVersion === plan.evaluationSetVersion &&
    evaluation.metricName === plan.metricName &&
    evaluation.metricDirection === plan.metricDirection &&
    evaluation.metric.status === "measured"
  );
}

/**
 * Bring a finished external/local run back through the held-out gate. Every identity the plan
 * bound must match the supplied candidate experiment and monitoring records; the incumbent enters
 * the gate on its freshly monitored metric, so the row 1615 gate compares like with like.
 */
export function completeExternalRetraining(input: {
  plan: ExternalRetrainPlan;
  experiments: readonly RegistryExperiment[];
  records: readonly RegistryStageRecord[];
  candidate: RegistryExperiment;
  incumbentEvaluation: ModelEvaluationRecord;
  candidateEvaluation: ModelEvaluationRecord;
  at: number;
}): ExternalRetrainCompletion {
  const { plan, candidate } = input;
  const incumbent = input.experiments.find((e) => e.artifactId === plan.incumbentArtifactId);
  if (!incumbent)
    return { status: "refused", reason: "Incumbent artifact is not in the registry." };
  if (incumbent.lineId !== plan.lineId) {
    return {
      status: "refused",
      reason: "Incumbent is no longer on the registry line the plan bound.",
    };
  }
  const stages = projectRegistryStages(input.experiments, input.records);
  if (stages.get(incumbent.artifactId) !== "active") {
    return {
      status: "refused",
      reason: "Incumbent is not the deployed (active) artifact on its line.",
    };
  }
  if (input.experiments.some((e) => e.artifactId === candidate.artifactId)) {
    return { status: "refused", reason: "Candidate artifact id is already in the registry." };
  }
  if (
    candidate.artifactId !== plan.candidateArtifactId ||
    candidate.jobId !== plan.candidateJobId ||
    candidate.lineId !== plan.lineId ||
    candidate.datasetSHA256 !== plan.datasetSHA256 ||
    candidate.evaluationSetSHA256 !== plan.evaluationSetSHA256 ||
    candidate.metricName !== plan.metricName ||
    candidate.metricDirection !== plan.metricDirection
  ) {
    return {
      status: "refused",
      reason:
        "Candidate does not match the plan's bound artifact, job, line, dataset or evaluation set.",
    };
  }
  if (candidate.metric.status !== "measured") {
    return {
      status: "refused",
      reason: "Candidate has no held-out metric; missing is never promoted.",
    };
  }
  if (!evaluationMatchesPlan(input.incumbentEvaluation, plan, incumbent.artifactId)) {
    return {
      status: "refused",
      reason: "Incumbent evaluation is not a measured result on the plan's evaluation set.",
    };
  }
  if (!evaluationMatchesPlan(input.candidateEvaluation, plan, candidate.artifactId)) {
    return {
      status: "refused",
      reason: "Candidate evaluation is not a measured result on the plan's evaluation set.",
    };
  }
  const candidateValue = (input.candidateEvaluation.metric as { value: number }).value;
  if (candidate.metric.value !== candidateValue) {
    return {
      status: "refused",
      reason: "Candidate experiment metric disagrees with its monitoring record.",
    };
  }
  const incumbentValue = (input.incumbentEvaluation.metric as { value: number }).value;
  const evaluations = [input.incumbentEvaluation, input.candidateEvaluation];
  const incumbentOnEvalSet: RegistryExperiment = {
    ...incumbent,
    evaluationSetSHA256: plan.evaluationSetSHA256,
    metricName: plan.metricName,
    metric: { status: "measured", value: incumbentValue },
    metricDirection: plan.metricDirection,
  };
  const gate = promoteToActive({
    experiments: [
      ...input.experiments.filter((e) => e.artifactId !== incumbent.artifactId),
      incumbentOnEvalSet,
      candidate,
    ],
    records: input.records,
    candidateArtifactId: candidate.artifactId,
    at: input.at,
    tolerance: plan.tolerance,
  });
  if (gate.status === "refused")
    return { status: "incumbent-kept", reason: gate.reason, evaluations };
  return { status: "replaced", evaluations, stageRecords: gate.records };
}
