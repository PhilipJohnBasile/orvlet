/**
 * Real job/artifact lineage for the model registry (specs/model-lab-lifecycle-rows-1614-1616.md,
 * "Lineage and demotion", row 1615 completion). Pure: a lineage record is minted only from an
 * actual training-run record — the row 1616 classical trainer's own result over the exact rows
 * it trained on — never hand-authored. It links run -> dataset version -> artifact -> evaluation
 * set and embeds the registry experiment the run produced; queries join the stored records with
 * row 1614 monitoring evaluations. This module performs no IO and owns no mutable state;
 * persistence stays with Main's lifecycle store.
 */
import { z } from "zod";
import {
  classicalSha256Hex,
  type ClassicalDataset,
  type ClassicalEvaluation,
  type ClassicalTrainResult,
} from "./classicalMlRow1616.js";
import {
  registryExperimentSchema,
  type RegistryExperiment,
  type RegistryMeasurement,
} from "./modelRegistryRow1615.js";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const id = z.string().min(1).max(256);

/**
 * One persisted lineage fact: this run (`jobId`) trained on this dataset version
 * (`datasetSHA256` over the exact rows, with the export's split hashes) and produced this
 * artifact, scored against this evaluation set. `experiment` is the registry entry the run
 * produced; the consistency checks below keep the links from drifting apart.
 */
export const registryLineageRecordSchema = z
  .strictObject({
    format: z.literal("orvlet.registry-lineage"),
    version: z.literal(1),
    jobId: id,
    artifactId: id,
    lineId: id,
    datasetSHA256: sha256,
    datasetRows: z.number().int().positive(),
    trainSHA256: sha256,
    testSHA256: sha256,
    evaluationSetSHA256: sha256,
    /** Monitoring-record ids (row 1614) this run itself produced, when any. */
    evaluationIds: z.array(z.string().uuid()).max(100).readonly(),
    experiment: registryExperimentSchema,
    recordedAt: z.number().int().positive(),
  })
  .superRefine((record, context) => {
    const experiment = record.experiment;
    if (experiment.artifactId !== record.artifactId)
      context.addIssue({ code: "custom", message: "Lineage artifact does not match its experiment." });
    if (experiment.jobId !== record.jobId)
      context.addIssue({ code: "custom", message: "Lineage job does not match its experiment." });
    if (experiment.lineId !== record.lineId)
      context.addIssue({ code: "custom", message: "Lineage line does not match its experiment." });
    if (experiment.datasetSHA256 !== record.datasetSHA256)
      context.addIssue({ code: "custom", message: "Lineage dataset does not match its experiment." });
    if (experiment.evaluationSetSHA256 !== record.evaluationSetSHA256)
      context.addIssue({ code: "custom", message: "Lineage evaluation set does not match its experiment." });
  });
export type RegistryLineageRecord = z.infer<typeof registryLineageRecordSchema>;

export type LineageMintResult =
  | { status: "minted"; lineage: RegistryLineageRecord }
  | { status: "refused"; reason: string };

const measuredOrMissing = (value: number | undefined, missingReason: string): RegistryMeasurement =>
  value !== undefined && Number.isFinite(value)
    ? { status: "measured", value }
    : { status: "missing", reason: missingReason };

/**
 * Mint lineage from a real classical run (row 1616 producer). The dataset hash is recomputed
 * from the exact rows the caller trained on; the split hashes, seed and held-out metrics come
 * from the trainer's own export/result. A trainer refusal, or an export that does not describe
 * the supplied dataset, mints nothing. When the caller scored the reloaded artifact on a
 * versioned evaluation set (`evaluation`), that measurement and set identity are what the
 * registry experiment carries; otherwise the trainer's held-out split (its `testSHA256`) is
 * the evaluation set and its held-out metric the measurement. Missing stays missing.
 */
export function lineageFromClassicalRun(input: {
  jobId: string;
  artifactId: string;
  lineId: string;
  baseModel: string;
  dataset: ClassicalDataset;
  trained: ClassicalTrainResult;
  evaluation?: ClassicalEvaluation | null;
  evaluationSetSHA256?: string;
  evaluationIds?: readonly string[];
  at: number;
}): LineageMintResult {
  if (input.trained.status === "refused") {
    return { status: "refused", reason: `No lineage for a refused run: ${input.trained.reason}` };
  }
  const { artifact, metrics } = input.trained;
  if (artifact.targetName !== input.dataset.targetName) {
    return { status: "refused", reason: "The trained artifact does not describe the supplied dataset's target." };
  }
  if (
    artifact.task !== "forecasting" &&
    JSON.stringify(artifact.featureNames) !== JSON.stringify(input.dataset.featureNames)
  ) {
    return { status: "refused", reason: "The trained artifact does not describe the supplied dataset's features." };
  }
  if (input.dataset.rows.length === 0 || input.dataset.rows.length !== input.dataset.targets.length) {
    return { status: "refused", reason: "Lineage needs the exact rows the run trained on." };
  }
  const evaluationSetSHA256 = input.evaluation ? input.evaluationSetSHA256 : artifact.testSHA256;
  if (!evaluationSetSHA256 || !sha256.safeParse(evaluationSetSHA256).success) {
    return { status: "refused", reason: "A scored run needs the SHA-256 identity of its evaluation set." };
  }
  const heldOut: { metricName: string; metricDirection: "lower" | "higher"; metric: RegistryMeasurement } =
    input.evaluation
      ? {
          metricName: input.evaluation.metricName,
          metricDirection: input.evaluation.metricDirection,
          metric: { status: "measured", value: input.evaluation.value },
        }
      : artifact.task === "classification"
        ? {
            metricName: "accuracy",
            metricDirection: "higher",
            metric: measuredOrMissing(metrics.accuracy, "The run reported no held-out accuracy."),
          }
        : {
            metricName: "rmse",
            metricDirection: "lower",
            metric: measuredOrMissing(metrics.rmse, "The run reported no held-out RMSE."),
          };
  const datasetSHA256 = classicalSha256Hex(
    JSON.stringify({ rows: input.dataset.rows, targets: input.dataset.targets }),
  );
  const experiment: RegistryExperiment = {
    artifactId: input.artifactId,
    lineId: input.lineId,
    jobId: input.jobId,
    datasetSHA256,
    baseModel: input.baseModel,
    recipe: `${artifact.task}/${artifact.algorithm}`,
    seed: artifact.seed,
    evaluationSetSHA256,
    metricName: heldOut.metricName,
    metric: heldOut.metric,
    metricDirection: heldOut.metricDirection,
    cost: {
      elapsedSeconds: { status: "missing", reason: "In-process classical run; not timed." },
      peakMemoryBytes: { status: "missing", reason: "In-process classical run; not profiled." },
    },
    outputSamples: [],
    createdAt: input.at,
  };
  const parsed = registryLineageRecordSchema.safeParse({
    format: "orvlet.registry-lineage",
    version: 1,
    jobId: input.jobId,
    artifactId: input.artifactId,
    lineId: input.lineId,
    datasetSHA256,
    datasetRows: input.dataset.rows.length,
    trainSHA256: artifact.trainSHA256,
    testSHA256: artifact.testSHA256,
    evaluationSetSHA256,
    evaluationIds: [...(input.evaluationIds ?? [])],
    experiment,
    recordedAt: input.at,
  });
  if (!parsed.success) {
    return { status: "refused", reason: parsed.error.issues[0]?.message ?? "The run did not form a valid lineage record." };
  }
  return { status: "minted", lineage: parsed.data };
}

/** The lineage record for one artifact, or null when no real run was recorded for it. */
export function lineageForArtifact(
  records: readonly RegistryLineageRecord[],
  artifactId: string,
): RegistryLineageRecord | null {
  return records.find((record) => record.artifactId === artifactId) ?? null;
}

/** Lineage records produced by one training run. */
export function lineageForJob(
  records: readonly RegistryLineageRecord[],
  jobId: string,
): RegistryLineageRecord[] {
  return records.filter((record) => record.jobId === jobId);
}

/** Lineage records whose run trained on one dataset version. */
export function lineageForDataset(
  records: readonly RegistryLineageRecord[],
  datasetSHA256: string,
): RegistryLineageRecord[] {
  return records.filter((record) => record.datasetSHA256 === datasetSHA256);
}

/** The monitoring facts a lineage chain reads (row 1614 records satisfy this shape). */
export interface LineageEvaluation {
  readonly id: string;
  readonly artifactId: string;
  readonly evaluationSetSHA256: string;
  readonly evaluatedAt: number;
}

export type LineageChain<Evaluation extends LineageEvaluation = LineageEvaluation> =
  | { status: "found"; lineage: RegistryLineageRecord; evaluations: readonly Evaluation[] }
  | { status: "missing"; reason: string };

/**
 * The end-to-end chain for one artifact: its producing run and dataset version (the lineage
 * record) joined with every monitoring evaluation recorded for it, oldest first. An artifact
 * with no lineage record reports `missing` — the chain is never fabricated from a stage alone.
 */
export function lineageChainForArtifact<Evaluation extends LineageEvaluation>(
  records: readonly RegistryLineageRecord[],
  evaluations: readonly Evaluation[],
  artifactId: string,
): LineageChain<Evaluation> {
  const lineage = lineageForArtifact(records, artifactId);
  if (!lineage) {
    return { status: "missing", reason: "No training-run lineage is recorded for this artifact." };
  }
  return {
    status: "found",
    lineage,
    evaluations: evaluations
      .filter((evaluation) => evaluation.artifactId === artifactId)
      .sort((a, b) => a.evaluatedAt - b.evaluatedAt),
  };
}
