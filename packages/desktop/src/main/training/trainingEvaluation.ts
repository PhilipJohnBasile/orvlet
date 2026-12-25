import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import {
  trainingEvaluationReportSchema,
  type AdapterRecord,
  type GgufQuantization,
  type TrainingEvaluationReport,
} from "@orvlet/shared/train-and-export";
import type { TrainingRunner } from "./trainingRunner.js";
import { hashRegularFile, hashTrainingModelDirectory, readRegularFile } from "./trainingEvidenceFiles.js";
import { ggufWorkerStatisticsSchema } from "./trainingEvaluationGguf.js";
import {
  artifactSupport,
  compareGreedyOutputs,
  hashAdapterConfig,
  hashModelComponents,
  type TrainingArtifactSupport,
} from "./trainingArtifactComponents.js";

export { hashRegularFile, hashTrainingModelDirectory, readRegularFile };

const SHA256 = /^[0-9a-f]{64}$/u;

const measurementSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("measured"), value: z.number().finite() }),
  z.strictObject({ status: z.literal("missing"), reason: z.string().min(1).max(512) }),
]);
type EvaluationMeasurements = TrainingEvaluationReport["measurements"];

const workerResultSchema = z.strictObject({
  version: z.literal(1),
  splitSHA256: z.string().regex(SHA256),
  evaluatedExamples: z.number().int().positive(),
  measurements: z.strictObject({
    baseModel: measurementSchema,
    trainedAdapter: measurementSchema,
    reloadedFusedModel: measurementSchema,
  }),
  greedyOutputs: z
    .discriminatedUnion("status", [
      z.strictObject({
        status: z.literal("measured"),
        maxNewTokens: z.number().int().min(1).max(64),
        trainedAdapter: z.array(z.array(z.number().int().nonnegative()).max(64)).min(1).max(4),
        reloadedFusedModel: z.array(z.array(z.number().int().nonnegative()).max(64)).min(1).max(4),
      }),
      z.strictObject({ status: z.literal("missing"), reason: z.string().min(1).max(512) }),
    ])
    .optional(),
  /** GGUF reload statistics; only when the evaluated export is a 16-bit GGUF. */
  gguf: ggufWorkerStatisticsSchema.optional(),
});

interface EvaluationSplit {
  readonly name: "test" | "validation";
  readonly path: string;
  readonly sha256: string;
  readonly rows: number;
  readonly evaluatedRows: number;
  readonly evaluatedRowsSHA256: string;
}

interface ArtifactDigest {
  readonly id: string;
  readonly sha256: string | null;
  readonly reason: string | null;
}

export interface TrainingEvaluationContext {
  readonly runner: TrainingRunner;
  readonly workerScript: string;
  readonly python: string;
  readonly jobId: string;
  readonly jobDirectory: string;
  readonly trainingDataDirectory: string;
  readonly baseModelId: string;
  readonly baseModelPath: string;
  readonly adapterDirectory: string;
  readonly adapter: AdapterRecord;
  readonly stagedFusedModelPath: string;
  readonly finalFusedModelPath: string;
  /** The add-on probe (mlx-lm version and loadable architectures) for the support record. */
  readonly assessment?: Parameters<typeof artifactSupport>[0]["assessment"];
  /** llama.cpp's bundled converter, when this build has one (GGUF eligibility). */
  readonly converterScript?: string;
  /**
   * A GGUF export: `stagedFusedModelPath` is then the converter's 16-bit GGUF file, reloaded from its
   * tensors with `configDirectory` (the 16-bit Fuse output the converter read) for configuration
   * and tokenizer, and `finalFusedModelPath` is the models-folder folder that receives the export.
   */
  readonly gguf?: { readonly configDirectory: string; readonly ggufPy: string; readonly quantization: GgufQuantization };
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readEvaluationSplit(dataDirectory: string, maxExamples: number): Promise<EvaluationSplit | undefined> {
  for (const candidate of [
    { name: "test", filename: "test.jsonl" },
    { name: "validation", filename: "valid.jsonl" },
  ] as const) {
    let content: Buffer;
    try {
      content = await readRegularFile(join(dataDirectory, candidate.filename));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const lines = content
      .toString("utf8")
      .split(/\r?\n/u)
      .filter((line) => line.trim().length > 0);
    if (lines.length === 0) continue;
    const selected = lines.slice(0, Math.max(0, maxExamples));
    return {
      name: candidate.name,
      path: join(dataDirectory, candidate.filename),
      sha256: digest(content),
      rows: lines.length,
      evaluatedRows: selected.length,
      evaluatedRowsSHA256: digest(Buffer.from(`${selected.join("\n")}\n`, "utf8")),
    };
  }
  return undefined;
}

async function artifactDigest(id: string, work: () => Promise<string>): Promise<ArtifactDigest> {
  try {
    return { id, sha256: await work(), reason: null };
  } catch {
    return { id, sha256: null, reason: "The artifact could not be read as a stable local file tree." };
  }
}

function metricFor(method: "sft" | "dpo" | "grpo" | "decision") {
  switch (method) {
    case "decision":
      return { name: "decision-candidate-logloss-brier" as const, label: "Decision candidate log loss + Brier", unit: "loss" as const };
    case "sft":
      return { name: "sft-token-negative-log-likelihood" as const, label: "Token negative log-likelihood", unit: "nats/token" as const };
    case "dpo":
      return { name: "dpo-objective-loss" as const, label: "DPO objective loss", unit: "loss" as const };
    case "grpo":
      return { name: "grpo-exact-match-reward" as const, label: "GRPO exact-match reward", unit: "fraction" as const };
  }
}

const missing = (reason: string) => ({ status: "missing" as const, reason: reason.slice(0, 512) });

async function writeReportFile(directory: string, report: TrainingEvaluationReport): Promise<string> {
  const target = join(directory, `.orvlet-training-evaluation-${report.id}.json`);
  const temporary = join(directory, `.${basename(target)}.partial`);
  await writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try {
    await link(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  await unlink(temporary).catch(() => {});
  return target;
}

async function readComponents(context: TrainingEvaluationContext) {
  try {
    return {
      baseModel: await hashModelComponents(context.baseModelPath),
      ...(context.gguf ? {} : { fusedModel: await hashModelComponents(context.stagedFusedModelPath) }),
      adapterConfig: await hashAdapterConfig(context.adapterDirectory),
    };
  } catch {
    return undefined;
  }
}

/** The evaluated export: a staged MLX model folder, or the converter's 16-bit GGUF file. */
function stagedDigest(context: TrainingEvaluationContext): Promise<string> {
  return context.gguf ? hashRegularFile(context.stagedFusedModelPath) : hashTrainingModelDirectory(context.stagedFusedModelPath);
}

/**
 * Measures one staged Fuse output and binds its values to stable base, adapter, split and output
 * hashes. The Python worker never creates the authoritative report.
 */
export async function evaluateTrainingArtifacts(context: TrainingEvaluationContext): Promise<TrainingEvaluationReport> {
  const method = context.adapter.hyperparameters.method ?? "sft";
  const hyperparameters = context.adapter.hyperparameters;
  const requestedExamples = hyperparameters.validationBatches < 0
    ? Number.MAX_SAFE_INTEGER
    : hyperparameters.validationBatches * hyperparameters.batchSize;
  // Row 1431: a decision adapter's splits are never read here; its protected test split is
  // consumed only by the one-shot frozen evaluation command, so this report stays unmeasured.
  const split = method === "decision" ? undefined : await readEvaluationSplit(context.trainingDataDirectory, requestedExamples).catch(() => undefined);

  const before = await Promise.all([
    artifactDigest(context.baseModelId, () => hashTrainingModelDirectory(context.baseModelPath)),
    artifactDigest(context.adapter.id, () => hashRegularFile(join(context.adapterDirectory, "adapters.safetensors"))),
    artifactDigest(basename(context.stagedFusedModelPath), () => stagedDigest(context)),
  ]);
  const componentsBefore = await readComponents(context);
  let greedy: z.infer<typeof workerResultSchema>["greedyOutputs"];
  let ggufStatistics: z.infer<typeof workerResultSchema>["gguf"];
  let measurements: EvaluationMeasurements = {
    baseModel: missing("A complete held-out measurement was not produced."),
    trainedAdapter: missing("A complete held-out measurement was not produced."),
    reloadedFusedModel: missing("A complete held-out measurement was not produced."),
  };
  let workerFailure: string | undefined;

  const adapterMatchesRecord = before[1].sha256 === context.adapter.adapterSHA256;
  if (method === "decision") workerFailure = "Decision adapters are measured only by the one-shot protected-test evaluation; the generic export evaluation does not read their held-out splits.";
  else if (!split) workerFailure = "No non-empty held-out test or validation split is available in this training job.";
  else if (split.evaluatedRows === 0) workerFailure = "The saved training settings disable held-out evaluation.";
  else if (!adapterMatchesRecord) workerFailure = "The adapter bytes no longer match the saved adapter record.";
  else if (before.some((item) => item.sha256 === null)) workerFailure = "At least one model artifact could not be hashed safely.";
  else {
    const workDirectory = join(context.jobDirectory, `.orvlet-training-evaluation-${randomUUID()}`);
    try {
      await mkdir(workDirectory, { recursive: false, mode: 0o700 });
      const configPath = join(workDirectory, "evaluation.json");
      const resultPath = join(workDirectory, "result.json");
      await writeFile(
        configPath,
        `${JSON.stringify({
          baseModelPath: context.baseModelPath,
          adapterDirectory: context.adapterDirectory,
          fusedModelPath: context.gguf ? context.gguf.configDirectory : context.stagedFusedModelPath,
          ...(context.gguf
            ? { gguf: { path: context.stagedFusedModelPath, configDirectory: context.gguf.configDirectory, ggufPy: context.gguf.ggufPy } }
            : {}),
          splitPath: split.path,
          splitSHA256: split.sha256,
          maxExamples: split.evaluatedRows,
          hyperparameters,
          resultPath,
        })}\n`,
        { mode: 0o600, flag: "wx" },
      );
      const run = await context.runner.runStep(context.jobId, "Evaluating held-out artifacts", context.python, [
        "-E",
        "-s",
        "-B",
        context.workerScript,
        "evaluate",
        configPath,
      ]);
      try {
        const parsed = workerResultSchema.parse(JSON.parse(await readFile(resultPath, "utf8")));
        if (run.code !== 0 || run.spawnError) workerFailure = "The local worker could not complete all evaluation steps.";
        else if (parsed.splitSHA256 !== split.sha256 || parsed.evaluatedExamples !== split.evaluatedRows) {
          workerFailure = "The worker evaluated a different held-out split or row count.";
        } else {
          measurements = parsed.measurements;
          greedy = parsed.greedyOutputs;
          ggufStatistics = parsed.gguf;
        }
      } catch {
        workerFailure = "The local worker did not return a valid held-out evaluation result.";
      }
    } catch {
      workerFailure = "The local worker could not complete all evaluation steps.";
    } finally {
      await rm(workDirectory, { recursive: true, force: true }).catch(() => {});
    }
  }

  const after = await Promise.all([
    artifactDigest(context.baseModelId, () => hashTrainingModelDirectory(context.baseModelPath)),
    artifactDigest(context.adapter.id, () => hashRegularFile(join(context.adapterDirectory, "adapters.safetensors"))),
    artifactDigest(basename(context.stagedFusedModelPath), () => stagedDigest(context)),
  ]);
  if (split) {
    const current = await readRegularFile(split.path).then(digest).catch(() => undefined);
    if (current !== split.sha256 || (after[1].sha256 && after[1].sha256 !== context.adapter.adapterSHA256)) {
      workerFailure = "The held-out split or adapter changed while it was being measured.";
    }
  }
  if (
    before[0].sha256 !== after[0].sha256 ||
    before[1].sha256 !== after[1].sha256 ||
    before[2].sha256 !== after[2].sha256
  ) {
    workerFailure = "A model artifact changed while it was being measured.";
  }
  const componentsAfter = await readComponents(context);
  if (JSON.stringify(componentsBefore) !== JSON.stringify(componentsAfter)) {
    workerFailure = "A model artifact changed while it was being measured.";
  }

  if (workerFailure) {
    measurements = {
      baseModel: missing(workerFailure),
      trainedAdapter: missing(workerFailure),
      reloadedFusedModel: missing(workerFailure),
    };
  }
  const outputEquivalence = workerFailure
    ? missing(workerFailure)
    : greedy?.status === "measured"
      ? compareGreedyOutputs(greedy.trainedAdapter, greedy.reloadedFusedModel, greedy.maxNewTokens)
      : missing(greedy?.reason ?? "The worker did not compare greedy outputs.");
  const support: TrainingArtifactSupport = await artifactSupport({
    baseModelPath: context.baseModelPath,
    ...(context.assessment ? { assessment: context.assessment } : {}),
    ...(context.converterScript ? { converterScript: context.converterScript } : {}),
  });
  const heldoutMetric = metricFor(method);
  const report = trainingEvaluationReportSchema.parse({
    format: "orvlet.training-evaluation",
    version: 1,
    id: randomUUID(),
    createdAt: Date.now(),
    trainingJobId: context.adapter.id,
    trainingDatasetSHA256: context.adapter.datasetSHA256,
    method,
    metric: heldoutMetric,
    evaluation: {
      split: split?.name ?? "unavailable",
      splitSHA256: split?.sha256 ?? null,
      splitRows: split?.rows ?? 0,
      evaluatedRows: split && !workerFailure ? split.evaluatedRows : 0,
      evaluatedRowsSHA256: split && !workerFailure ? split.evaluatedRowsSHA256 : null,
      seed: method === "sft" || method === "decision" ? null : method === "dpo" ? 0 : (hyperparameters.seed + 0x5f3759df) >>> 0,
      settings: {
        maxSequenceLength: hyperparameters.maxSequenceLength,
        batchSize: hyperparameters.batchSize,
        validationBatches: hyperparameters.validationBatches,
        dpoBeta: method === "dpo" ? hyperparameters.dpoBeta : null,
        grpoGroupSize: method === "grpo" ? hyperparameters.grpoGroupSize : null,
        grpoTemperature: method === "grpo" ? hyperparameters.grpoTemperature : null,
      },
      reason: workerFailure ?? null,
    },
    artifacts: {
      baseModel: after[0],
      adapter: after[1],
      fusedModel: { ...after[2], id: basename(context.finalFusedModelPath) },
    },
    measurements,
    evidenceVerified:
      Boolean(split && !workerFailure) && after.every((artifact) => artifact.sha256 !== null) && adapterMatchesRecord,
    ...(componentsAfter ? { components: componentsAfter } : {}),
    outputEquivalence,
    support,
    ...(context.gguf
      ? {
          gguf: {
            quantization: context.gguf.quantization,
            source: after[2],
            tensors: workerFailure ? missing(workerFailure) : ggufStatistics?.tensors ?? missing("The worker did not reload the GGUF file."),
            tokenizer: workerFailure ? missing(workerFailure) : ggufStatistics?.tokenizer ?? missing("The worker did not reload the GGUF file."),
            measurement: measurements.reloadedFusedModel,
            outputEquivalence,
          },
        }
      : {}),
  });
  return report;
}

/** Changes a staging-bound report to missing when the final managed-library bytes differ. */
export async function bindTrainingEvaluationToFinalModel(
  report: TrainingEvaluationReport,
  finalModelDirectory: string,
): Promise<TrainingEvaluationReport> {
  const finalDigest = await hashTrainingModelDirectory(finalModelDirectory).catch(() => undefined);
  if (finalDigest === report.artifacts.fusedModel.sha256) {
    return trainingEvaluationReportSchema.parse({
      ...report,
      artifacts: { ...report.artifacts, fusedModel: { ...report.artifacts.fusedModel, id: basename(finalModelDirectory) } },
    });
  }
  const reason = "The final model bytes differ from the artifact that was reloaded and measured.";
  return trainingEvaluationReportSchema.parse({
    ...report,
    evidenceVerified: false,
    artifacts: {
      ...report.artifacts,
      fusedModel: {
        id: basename(finalModelDirectory),
        sha256: finalDigest ?? null,
        reason: finalDigest ? "The final output does not match the reloaded staging artifact." : "The final model could not be hashed safely.",
      },
    },
    evaluation: { ...report.evaluation, reason },
    measurements: { ...report.measurements, reloadedFusedModel: missing(reason) },
    ...(report.outputEquivalence ? { outputEquivalence: missing(reason) } : {}),
  });
}

/** Persists the same bounded report beside the adapter and its evaluated exported model. */
export async function persistTrainingEvaluationReport(
  report: TrainingEvaluationReport,
  adapterDirectory: string,
  fusedModelDirectory: string,
): Promise<void> {
  const adapterSidecar = await writeReportFile(adapterDirectory, report);
  try {
    await writeReportFile(fusedModelDirectory, report);
  } catch (error) {
    await rm(adapterSidecar, { force: true }).catch(() => {});
    throw error;
  }
}
