/**
 * Model Lab lifecycle view models (specs/model-lab-lifecycle-rows-1614-1616.md):
 * projecting Main's immutable adapter records into registry experiments, and
 * parsing the numeric samples the drift card takes. Pure; no IO. Metric
 * provenance is kept per row so the surface never presents an adapter-record
 * validation loss as an artifact-verified held-out measurement.
 */
import {
  registryExperimentSchema,
  registryStageRecordSchema,
  trainingEvaluationReportSchema,
  type RegistryExperiment,
  type RegistryStageRecord,
  type TrainingAdapterView,
  type TrainingJob,
} from "@orvlet/shared";

export type RegistryMetricSource = "artifact-verified evaluation report" | "adapter record validation loss";

export interface RegistryExperimentRow {
  readonly experiment: RegistryExperiment;
  /** Which record the metric and evaluation identity came from; shown in the UI. */
  readonly metricSource: RegistryMetricSource;
  /** The adapter's display name, for rows and buttons. */
  readonly name: string;
}

export interface RegistryProjection {
  readonly rows: readonly RegistryExperimentRow[];
  /** Adapters that could not form a valid registry experiment, with the reason. */
  readonly skipped: readonly { adapterId: string; reason: string }[];
}

const measuredOrMissing = (value: number | null, missingReason: string) =>
  value !== null && Number.isFinite(value)
    ? ({ status: "measured", value } as const)
    : ({ status: "missing", reason: missingReason } as const);

/**
 * Project adapter records into registry experiments. Lines group by base
 * model (adapters competing for the same active slot). The metric prefers
 * the newest artifact-verified evaluation report bound to the adapter;
 * otherwise it is the record's validation loss, keyed to the dataset
 * hash. Adapters whose projection fails validation are skipped and named.
 */
export function buildRegistryExperiments(
  adapters: readonly TrainingAdapterView[],
  jobs: readonly TrainingJob[] = [],
): RegistryProjection {
  const rows: RegistryExperimentRow[] = [];
  const skipped: { adapterId: string; reason: string }[] = [];
  for (const view of adapters) {
    const record = view.record;
    const reports = (view.evaluationReports ?? []).flatMap((value) => {
      const parsed = trainingEvaluationReportSchema.safeParse(value);
      if (!parsed.success) return [];
      const report = parsed.data;
      if (
        !report.evidenceVerified ||
        report.evaluation.splitSHA256 === null ||
        report.artifacts.adapter.id !== record.id ||
        report.artifacts.baseModel.id !== record.baseModel ||
        report.artifacts.adapter.sha256 !== record.adapterSHA256 ||
        report.trainingDatasetSHA256 !== record.datasetSHA256
      ) {
        return [];
      }
      return [report];
    });
    const report = reports.sort((a, b) => b.createdAt - a.createdAt)[0];
    // The job that produced this adapter, when Main still lists it. An adapter
    // with neither a verified report (which names its job) nor a listed job is
    // skipped rather than given a guessed job identity.
    const jobId = report?.trainingJobId ?? jobs.find((job) => job.adapterId === record.id)?.id;
    if (!jobId) {
      skipped.push({ adapterId: record.id, reason: "No training job or verified evaluation report names the job that produced this adapter." });
      continue;
    }
    const hp = record.hyperparameters;
    const candidate: RegistryExperiment = report
      ? {
          artifactId: record.id,
          lineId: record.baseModel,
          jobId,
          datasetSHA256: record.datasetSHA256,
          baseModel: record.baseModel,
          recipe: `${hp.method}-${hp.fineTuneType}-r${hp.rank}`,
          seed: hp.seed,
          evaluationSetSHA256: report.evaluation.splitSHA256!,
          metricName: report.metric.name,
          metric: report.measurements.trainedAdapter,
          metricDirection: report.method === "grpo" ? "higher" : "lower",
          cost: {
            elapsedSeconds: measuredOrMissing(record.trainedSeconds, "Training time was not recorded."),
            peakMemoryBytes: measuredOrMissing(record.peakMemoryBytes, "Peak memory was not recorded."),
          },
          outputSamples: [],
          createdAt: Math.round(record.createdAt),
        }
      : {
          artifactId: record.id,
          lineId: record.baseModel,
          jobId,
          datasetSHA256: record.datasetSHA256,
          baseModel: record.baseModel,
          recipe: `${hp.method}-${hp.fineTuneType}-r${hp.rank}`,
          seed: hp.seed,
          evaluationSetSHA256: record.datasetSHA256,
          metricName: "validation-loss",
          metric: measuredOrMissing(record.finalValidLoss, "No validation loss was recorded for this adapter."),
          metricDirection: "lower",
          cost: {
            elapsedSeconds: measuredOrMissing(record.trainedSeconds, "Training time was not recorded."),
            peakMemoryBytes: measuredOrMissing(record.peakMemoryBytes, "Peak memory was not recorded."),
          },
          outputSamples: [],
          createdAt: Math.round(record.createdAt),
        };
    const parsed = registryExperimentSchema.safeParse(candidate);
    if (!parsed.success) {
      skipped.push({ adapterId: record.id, reason: parsed.error.issues[0]?.message ?? "Adapter record is not a valid registry experiment." });
      continue;
    }
    rows.push({
      experiment: parsed.data,
      metricSource: report ? "artifact-verified evaluation report" : "adapter record validation loss",
      name: record.name,
    });
  }
  return { rows, skipped };
}

export type NumericSamplesParse = { status: "parsed"; values: number[] } | { status: "refused"; reason: string };

/** Comma-, space- or newline-separated finite numbers; anything else refuses the whole input. */
export function parseNumericSamples(text: string): NumericSamplesParse {
  const tokens = text.split(/[,\s]+/u).filter((token) => token.length > 0);
  if (tokens.length === 0) return { status: "refused", reason: "No numeric samples given." };
  const values: number[] = [];
  for (const token of tokens) {
    const value = Number(token);
    if (!Number.isFinite(value)) return { status: "refused", reason: `"${token}" is not a finite number.` };
    values.push(value);
  }
  return { status: "parsed", values };
}

export type StageRecordsParse = { status: "parsed"; records: RegistryStageRecord[] } | { status: "refused"; reason: string };

/** Validate stage records read from local storage or a pasted export; invalid input keeps nothing. */
export function parseStageRecords(text: string | null): StageRecordsParse {
  if (text === null || text.trim().length === 0) return { status: "parsed", records: [] };
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(text);
  } catch {
    return { status: "refused", reason: "Stage records are not valid JSON." };
  }
  if (!Array.isArray(parsedJson)) return { status: "refused", reason: "Stage records must be a JSON array." };
  const records: RegistryStageRecord[] = [];
  for (const entry of parsedJson) {
    const parsed = registryStageRecordSchema.safeParse(entry);
    if (!parsed.success) return { status: "refused", reason: "A stage record failed validation; no records were loaded." };
    records.push(parsed.data);
  }
  return { status: "parsed", records };
}
