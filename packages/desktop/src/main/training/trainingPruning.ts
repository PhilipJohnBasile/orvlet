import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import {
  structuredPruningDecision,
  structuredPruningReportSchema,
  structuredPruningResultSchema,
  type StructuredPruningReport,
  type DerivationLicenseCheck,
  type StructuredPruningRequest,
  type TrainingJob,
} from "@orvlet/shared/train-and-export";
import type { ExportContext } from "./trainingExports.js";
import { hashRegularFile, hashTrainingModelDirectory } from "./trainingEvidenceFiles.js";
import { recordDerivedModel } from "./trainingLineageRows2815-2816.js";

/** The engine labels unquantized Hugging Face folders `safetensors` and quantized MLX ones `mlx`. */
export const isPrunableFormat = (format: string) => format === "safetensors" || format === "mlx";

/** True when `config.json` declares MLX or Hugging Face quantization (or cannot be read as a JSON object). */
export async function isQuantizedModelFolder(directory: string): Promise<boolean> {
  try {
    const config: unknown = JSON.parse(await readFile(join(directory, "config.json"), "utf8"));
    if (typeof config !== "object" || config === null || Array.isArray(config)) return true;
    return "quantization" in config || "quantization_config" in config;
  } catch {
    return true;
  }
}

/** Sidecar name; excluded from model tree hashes (trainingEvidenceFiles.ts) like `.orvlet-model.json`. */
export const STRUCTURED_PRUNING_REPORT_FILE = ".orvlet-structured-pruning.json";

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

async function moveFolder(source: string, destination: string): Promise<void> {
  try {
    await rename(source, destination);
  } catch {
    await mkdir(destination, { recursive: true });
    for (const name of await readdir(source)) await copyFile(join(source, name), join(destination, name));
    await rm(source, { recursive: true, force: true });
  }
}

function workerFailure(lines: readonly string[], fallback: string): string {
  for (const line of lines) {
    try {
      const value = JSON.parse(line) as { event?: string; message?: string };
      if (value.event === "error" && value.message) return value.message;
    } catch {
      // Not a worker event.
    }
  }
  return fallback;
}

/**
 * Structured pruning job (specs/structured-pruning-row1561.md). The Python worker prunes, optionally
 * distills, reloads and measures into a staging folder. Main then re-hashes the source and the staged
 * output, re-derives the quality decision from the measured numbers, and promotes the folder into
 * the models folder only when the declared quality floor holds.
 */
export async function runPruneJob(
  context: ExportContext,
  job: TrainingJob,
  python: string,
  input: { base: OrvletEngineModel; outputDirectory: string; request: StructuredPruningRequest; recovered?: OrvletEngineModel; licenseCheck?: DerivationLicenseCheck },
): Promise<void> {
  const { base, request } = input;
  if (!isPrunableFormat(base.format)) return context.finish(job.id, { error: "Structured pruning needs a safetensors model from the Library." });
  if (await exists(input.outputDirectory)) return context.finish(job.id, { error: `${input.outputDirectory} already exists.` });
  let heldOutSHA256: string;
  try {
    heldOutSHA256 = await hashRegularFile(request.heldOutPath);
    if (request.calibrationPath && (await hashRegularFile(request.calibrationPath)) === heldOutSHA256) {
      return context.finish(job.id, { error: "The calibration file is identical to the held-out file; use a separate calibration split." });
    }
  } catch {
    return context.finish(job.id, { error: "The held-out or calibration file is not a readable regular file." });
  }
  if (request.policy.recovery.mode === "distill" && !request.calibrationPath) {
    return context.finish(job.id, { error: "Distillation recovery needs a calibration file separate from the held-out file." });
  }
  if (request.policy.experts && !request.calibrationPath) {
    return context.finish(job.id, { error: "Expert pruning needs a calibration file separate from the held-out file to measure routed-expert saliency." });
  }
  if (request.policy.importance === "activation" && !request.calibrationPath) {
    return context.finish(job.id, { error: "Activation importance needs a calibration file separate from the held-out file." });
  }

  if (request.policy.recovery.mode === "adopt") {
    if (!input.recovered || !isPrunableFormat(input.recovered.format)) return context.finish(job.id, { error: "Adopt recovery needs a safetensors model from the Library as the recovered folder." });
    if (input.recovered.id === base.id) return context.finish(job.id, { error: "The recovered model must differ from the source model." });
  }
  const directory = context.jobDirectory(job.id);
  const work = join(directory, "prune");
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true, mode: 0o700 });
  const sourceBefore = await hashTrainingModelDirectory(base.path).catch(() => undefined);
  if (!sourceBefore) return context.finish(job.id, { error: "The source model could not be hashed as a stable local file tree." });

  const configPath = join(directory, "prune.json");
  await writeFile(
    configPath,
    JSON.stringify({
      sourceDirectory: base.path,
      outputDirectory: work,
      heldOutPath: request.heldOutPath,
      ...(request.calibrationPath ? { calibrationPath: request.calibrationPath } : {}),
      ...(input.recovered ? { recoveredDirectory: input.recovered.path } : {}),
      policy: request.policy,
    }),
    { mode: 0o600 },
  );
  const recoveredBefore = input.recovered ? await hashTrainingModelDirectory(input.recovered.path).catch(() => undefined) : undefined;
  if (input.recovered && !recoveredBefore) return context.finish(job.id, { error: "The recovered model could not be hashed as a stable local file tree." });
  const step = request.policy.recovery.mode === "distill" ? "Pruning, distilling and measuring"
    : request.policy.experts ? "Measuring routed-expert saliency, pruning experts and measuring" : "Pruning and measuring";
  const run = await context.runner.runStep(job.id, step, python, ["-E", "-s", "-B", context.workerScript, "prune", configPath]);
  if (run.code !== 0 || run.spawnError) {
    return context.finish(job.id, { error: `Pruning: ${workerFailure(run.lines, run.spawnError ?? `The worker ended (${run.signal ? `signal ${run.signal}` : `exit code ${run.code ?? "unknown"}`}). The job's worker.log has the details.`)}` });
  }
  let parsed: ReturnType<typeof structuredPruningResultSchema.parse>;
  try {
    parsed = structuredPruningResultSchema.parse(JSON.parse(await readFile(join(work, "result.json"), "utf8")));
  } catch {
    return context.finish(job.id, { error: "Pruning: the worker did not return a valid result." });
  }
  if (parsed.decision === "rejected") {
    return context.finish(job.id, { error: `Pruning refused (${parsed.code}): ${parsed.message}` });
  }
  const staged = join(work, "pruned");
  if (parsed.output.directory !== staged) return context.finish(job.id, { error: "Pruning: the worker reported an unexpected output folder." });
  const [sourceAfter, stagedHash] = await Promise.all([
    hashTrainingModelDirectory(base.path).catch(() => undefined),
    hashTrainingModelDirectory(staged).catch(() => undefined),
  ]);
  if (sourceAfter !== sourceBefore || parsed.source.treeSHA256 !== sourceBefore) return context.finish(job.id, { error: "The source model changed while it was being pruned; nothing was added." });
  if (stagedHash === undefined || stagedHash !== parsed.output.treeSHA256) {
    return context.finish(job.id, { error: "The pruned artifact does not match the files the worker measured; nothing was added." });
  }
  if (parsed.heldOut.sha256 !== heldOutSHA256) return context.finish(job.id, { error: "The worker measured a different held-out file; nothing was added." });
  if (JSON.stringify(parsed.policy) !== JSON.stringify(request.policy)) {
    return context.finish(job.id, { error: "The worker applied a different policy than requested; nothing was added." });
  }
  if (input.recovered && (parsed.recovery.mode !== "adopt" || parsed.recovery.recoveredTreeSHA256 !== recoveredBefore)) {
    return context.finish(job.id, { error: "The worker adopted a different recovered folder than the one selected; nothing was added." });
  }
  if (parsed.structure.experts) {
    // Routed-expert pruning keeps its saliency evidence in the job folder, bound to the hash the worker reported.
    const saliency = join(work, "reap-saliency.json");
    const saliencySHA256 = await hashRegularFile(saliency).catch(() => undefined);
    if (saliencySHA256 !== parsed.structure.experts.saliencySHA256) {
      return context.finish(job.id, { error: "The routed-expert saliency file does not match the one the worker reported; nothing was added." });
    }
    await copyFile(saliency, join(directory, "reap-saliency.json"));
  }
  const decision = structuredPruningDecision(parsed);
  if (decision !== parsed.decision) return context.finish(job.id, { error: "The worker's quality decision does not match its measurements; nothing was added." });

  const promoted = decision === "accepted";
  const report: StructuredPruningReport = structuredPruningReportSchema.parse({
    format: "orvlet.structured-pruning",
    version: 1,
    createdAt: new Date(context.now()).toISOString(),
    sourceModelId: base.id,
    outputName: request.name,
    sourceUnchanged: true,
    outputHashVerified: true,
    decision,
    promoted,
    result: parsed,
  });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  await writeFile(join(directory, STRUCTURED_PRUNING_REPORT_FILE), text, { mode: 0o600 });
  if (!promoted) {
    const ratio = parsed.comparison.lossRatio.toFixed(3);
    return context.finish(job.id, {
      error: `Quality floor failed: held-out loss ratio ${ratio} exceeds ${request.policy.qualityFloor.maxLossRatio}. The pruned model was not added to the Library; the report is in the job folder.`,
    });
  }
  await writeFile(
    join(staged, ".orvlet-model.json"),
    JSON.stringify(
      {
        derivedFrom: {
          baseModel: base.id,
          structuredPruning: {
            treeSHA256: parsed.output.treeSHA256,
            sourceTreeSHA256: parsed.source.treeSHA256,
            lossRatio: parsed.comparison.lossRatio,
            ...(parsed.structure.experts ? { experts: { before: parsed.structure.experts.before, after: parsed.structure.experts.after } } : {}),
          },
        },
        ...(base.license ? { license: { id: base.license.id, name: base.license.name, link: base.license.link } } : {}),
        createdAt: new Date(context.now()).toISOString(),
      },
      null,
      2,
    ),
  );
  await writeFile(join(staged, STRUCTURED_PRUNING_REPORT_FILE), text, { mode: 0o600 });
  if (await exists(input.outputDirectory)) return context.finish(job.id, { error: `${input.outputDirectory} already exists.` });
  await mkdir(join(input.outputDirectory, ".."), { recursive: true });
  await moveFolder(staged, input.outputDirectory);
  await rm(work, { recursive: true, force: true });
  await recordDerivedModel({
    outputDirectory: input.outputDirectory, hashTarget: input.outputDirectory, modelName: basename(input.outputDirectory), now: context.now,
    parents: input.recovered ? [base, input.recovered] : [base],
    step: {
      kind: "prune", label: `Structured pruning of ${base.id}`,
      recipe: { op: "pruneModel", model: base.id, ...(input.recovered ? { recoveredModel: input.recovered.id } : {}) },
      scores: [{ metric: "held-out-loss-ratio", subject: "pruned model vs source", value: parsed.comparison.lossRatio, unit: "ratio", reason: null }],
    },
    licenseCheck: input.licenseCheck, logger: context.logger,
  });
  context.finish(job.id, { outputPath: input.outputDirectory });
}
