/**
 * Local fine-tune wiring for drift retraining (specs/model-lab-lifecycle-rows-1614-1616.md,
 * "Local fine-tune wiring", rows 1614/1615). Pure: Main measures an adapter on a versioned
 * evaluation set with its own worker and turns the worker's result into a `main-measured`
 * monitoring record here; completion of a `local-fine-tune` plan mints registry experiments from
 * Main's immutable adapter records and runs the unchanged handoff completion and row 1615 gate.
 * Nothing here starts a process, reads a file or owns state.
 */
import { z } from "zod";
import {
  completeExternalRetraining,
  type ExternalRetrainCompletion,
  type ExternalRetrainPlan,
} from "./externalRetrainHandoffRow1614.js";
import {
  registryExperimentSchema,
  type RegistryExperiment,
  type RegistryStageRecord,
} from "./modelRegistryRow1615.js";
import {
  EVALUATION_MAX_NUMERIC_SAMPLES,
  modelEvaluationRecordSchema,
  type ModelEvaluationRecord,
} from "./retrainReplaceChainRow1614.js";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
/** Same shape as the Train protocol's adapter id (kept local to avoid a protocol import cycle). */
const adapterId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);

/** The one metric Main's adapter set evaluation measures: token-weighted mean held-out loss. */
export const ADAPTER_SET_EVALUATION_METRIC = "heldout-mean-token-loss";
/** Largest evaluation set file Main reads, and the most rows it scores. */
export const ADAPTER_SET_EVALUATION_MAX_BYTES = 8 * 1024 * 1024;
export const ADAPTER_SET_EVALUATION_MAX_EXAMPLES = 500;

/** Train-channel requests of this slice (joined into the lifecycle request union). */
export const localRetrainWiringRequestSchemas = [
  z
    .object({
      op: z.literal("evaluateAdapterOnSet"),
      adapterId,
      /** The registry line the record belongs to (the adapter's base model). */
      lineId: z.string().min(1).max(256),
      /** A JSONL evaluation set the user chose; Main hashes the exact bytes it scores. */
      evaluationSetPath: z.string().min(1).max(4096).startsWith("/"),
      evaluationSetVersion: z.string().min(1).max(128),
    })
    .strict(),
  z.object({ op: z.literal("completeExternalRetrainPlan"), planId: z.string().uuid() }).strict(),
] as const;

/** What the worker's `evaluate-set` command reports (one JSON line, event `set-evaluation`). */
export const adapterSetEvaluationWorkerResultSchema = z.strictObject({
  version: z.literal(1),
  evaluationSetSHA256: sha256,
  examples: z.number().int().positive().max(ADAPTER_SET_EVALUATION_MAX_EXAMPLES),
  tokens: z.number().int().positive(),
  meanTokenLoss: z.number().finite().nonnegative(),
  perExampleLoss: z.array(z.number().finite().nonnegative()).max(ADAPTER_SET_EVALUATION_MAX_EXAMPLES),
  /** The row of the set each `perExampleLoss` entry scores (rows are visited by tokenized length, not file order). */
  perExampleRow: z.array(z.number().int().nonnegative()).max(ADAPTER_SET_EVALUATION_MAX_EXAMPLES).optional(),
});
export type AdapterSetEvaluationWorkerResult = z.infer<typeof adapterSetEvaluationWorkerResultSchema>;

/**
 * Turn the worker's measurement into a `main-measured` monitoring record. Refuses (throws) when the
 * worker scored other bytes than the ones Main hashed or its counts disagree with itself.
 */
export function evaluationRecordFromSetEvaluation(input: {
  id: string;
  artifactId: string;
  lineId: string;
  expectedSHA256: string;
  evaluationSetVersion: string;
  result: AdapterSetEvaluationWorkerResult;
  at: number;
}): ModelEvaluationRecord {
  const result = adapterSetEvaluationWorkerResultSchema.parse(input.result);
  if (result.evaluationSetSHA256 !== input.expectedSHA256) {
    throw new Error("The worker scored a different evaluation set than the one Main hashed.");
  }
  if (result.perExampleLoss.length !== result.examples) {
    throw new Error("The worker's per-example losses do not match its example count.");
  }
  return modelEvaluationRecordSchema.parse({
    format: "orvlet.model-evaluation",
    version: 1,
    id: input.id,
    artifactId: input.artifactId,
    lineId: input.lineId,
    evaluationSetSHA256: result.evaluationSetSHA256,
    evaluationSetVersion: input.evaluationSetVersion,
    metricName: ADAPTER_SET_EVALUATION_METRIC,
    metricDirection: "lower",
    metric: { status: "measured", value: result.meanTokenLoss },
    numericSamples: result.perExampleLoss.slice(0, EVALUATION_MAX_NUMERIC_SAMPLES),
    evaluatedAt: Math.round(input.at),
    provenance: "main-measured",
  });
}

/** The adapter-record fields the registry projection reads. */
export interface RegistryAdapterRecordFacts {
  readonly id: string;
  readonly baseModel: string;
  readonly datasetSHA256: string;
  readonly hyperparameters: { readonly method: string; readonly fineTuneType: string; readonly rank: number; readonly seed: number };
  readonly finalValidLoss: number | null;
  readonly trainedSeconds: number | null;
  readonly peakMemoryBytes: number | null;
  readonly createdAt: number;
}

const measuredOrMissing = (value: number | null, reason: string) =>
  value !== null && Number.isFinite(value) ? ({ status: "measured", value } as const) : ({ status: "missing", reason } as const);

/**
 * One registry experiment from an immutable local adapter record. The line is the base model and
 * the job is the adapter id (a local fine-tune's adapter id is its job id). With `evaluation`, the
 * metric and evaluation identity come from that monitoring record; otherwise from the record's
 * validation loss keyed to its dataset hash (the same fallback the Train registry card shows).
 */
export function registryExperimentFromAdapterRecord(
  record: RegistryAdapterRecordFacts,
  evaluation?: ModelEvaluationRecord,
): RegistryExperiment {
  const hp = record.hyperparameters;
  return registryExperimentSchema.parse({
    artifactId: record.id,
    lineId: record.baseModel,
    jobId: record.id,
    datasetSHA256: record.datasetSHA256,
    baseModel: record.baseModel,
    recipe: `${hp.method}-${hp.fineTuneType}-r${hp.rank}`,
    seed: hp.seed,
    evaluationSetSHA256: evaluation ? evaluation.evaluationSetSHA256 : record.datasetSHA256,
    metricName: evaluation ? evaluation.metricName : "validation-loss",
    metric: evaluation ? evaluation.metric : measuredOrMissing(record.finalValidLoss, "No validation loss was recorded for this adapter."),
    metricDirection: evaluation ? evaluation.metricDirection : "lower",
    cost: {
      elapsedSeconds: measuredOrMissing(record.trainedSeconds, "Training time was not recorded."),
      peakMemoryBytes: measuredOrMissing(record.peakMemoryBytes, "Peak memory was not recorded."),
    },
    outputSamples: [],
    createdAt: Math.max(1, Math.round(record.createdAt)),
  });
}

/** Newest `main-measured` evaluation of one artifact on the plan's set, taken at or after the plan. */
export function freshPlanEvaluation(
  plan: ExternalRetrainPlan,
  evaluations: readonly ModelEvaluationRecord[],
  artifactId: string,
): ModelEvaluationRecord | undefined {
  return evaluations
    .filter(
      (record) =>
        record.provenance === "main-measured" &&
        record.artifactId === artifactId &&
        record.lineId === plan.lineId &&
        record.evaluationSetSHA256 === plan.evaluationSetSHA256 &&
        record.evaluationSetVersion === plan.evaluationSetVersion &&
        record.metricName === plan.metricName &&
        record.metricDirection === plan.metricDirection &&
        record.evaluatedAt >= plan.createdAt,
    )
    .sort((a, b) => b.evaluatedAt - a.evaluatedAt)[0];
}

/**
 * Complete a `local-fine-tune` plan from Main's own records: the candidate adapter Main recorded
 * for the plan's bound job, and fresh `main-measured` evaluations of candidate and incumbent on the
 * plan's set. Everything else is the unchanged `completeExternalRetraining` and row 1615 gate.
 */
export function completeLocalRetrainPlan(input: {
  plan: ExternalRetrainPlan;
  adapters: readonly RegistryAdapterRecordFacts[];
  records: readonly RegistryStageRecord[];
  evaluations: readonly ModelEvaluationRecord[];
  at: number;
}): ExternalRetrainCompletion {
  const { plan } = input;
  if (plan.trainer !== "local-fine-tune") {
    return { status: "refused", reason: `Only local fine-tune plans complete from Main's adapter records; this plan names ${plan.trainer}.` };
  }
  const candidateRecord = input.adapters.find((record) => record.id === plan.candidateArtifactId);
  if (!candidateRecord) {
    return { status: "refused", reason: "The plan's candidate adapter has not been trained yet (no finished adapter record)." };
  }
  if (candidateRecord.trainedSeconds === null || !Number.isFinite(candidateRecord.trainedSeconds)) {
    return { status: "refused", reason: "The candidate's training time was not recorded, so the plan's compute budget cannot be checked." };
  }
  if (candidateRecord.trainedSeconds > plan.maxComputeSeconds) {
    return {
      status: "refused",
      reason: `The candidate trained for ${Math.round(candidateRecord.trainedSeconds)} s, beyond the plan's ${plan.maxComputeSeconds} s compute budget.`,
    };
  }
  const candidateEvaluation = freshPlanEvaluation(plan, input.evaluations, candidateRecord.id);
  if (!candidateEvaluation) {
    return { status: "refused", reason: "The candidate has no Main-measured evaluation on the plan's set since the plan was recorded." };
  }
  const incumbentEvaluation = freshPlanEvaluation(plan, input.evaluations, plan.incumbentArtifactId);
  if (!incumbentEvaluation) {
    return { status: "refused", reason: "The incumbent has no Main-measured evaluation on the plan's set since the plan was recorded." };
  }
  const experiments: RegistryExperiment[] = [];
  for (const record of input.adapters) {
    if (record.id === candidateRecord.id) continue;
    try {
      experiments.push(registryExperimentFromAdapterRecord(record));
    } catch {
      // A record that cannot form a valid experiment is not on the registry (as in the Train card).
    }
  }
  return completeExternalRetraining({
    plan,
    experiments,
    records: input.records,
    candidate: registryExperimentFromAdapterRecord(candidateRecord, candidateEvaluation),
    incumbentEvaluation,
    candidateEvaluation,
    at: input.at,
  });
}
