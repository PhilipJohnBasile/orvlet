import { copyFile, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { GATED_JOB_ERROR_PREFIX, classifyGatedDownload } from "@orvlet/shared/document-parser-models";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import { addonPackages, addonRequirementArguments, type AdapterRecord, type DerivationLicenseCheck, type GgufCalibrationSource, type GgufQuantization, type GgufTensorTypeOverride, type MlxJangProfile, type MlxOQLevel, type PythonAssessment, type TrainingEvaluationReport, type TrainingJob } from "@orvlet/shared/train-and-export";
import type { TrainingRunner } from "./trainingRunner.js";
import { recordFuseLineage, recordGgufLineage, recordQuantizeLineage } from "./trainingLineageRows2815-2816.js";
import { bindTrainingEvaluationToFinalGguf } from "./trainingEvaluationGguf.js";
import {
  bindTrainingEvaluationToFinalModel,
  evaluateTrainingArtifacts,
  persistTrainingEvaluationReport,
} from "./trainingEvaluation.js";
import { exists, failure, ok } from "./trainingExportHelpers.js";
import { admitQuantizationFactoryGates, type QuantizationFactoryGateOptions } from "./modelFactoryPipelineGates.js";

export { exists, failure, mlxQuantizeOptions, modelFolderName, ok } from "./trainingExportHelpers.js";
export { runNativeLoraMergeJob } from "./trainingNativeLoraMerge.js";

/**
 * The export and environment jobs (specs/train-and-export.md, "Export" and "Python add-on"): each is
 * a sequence of single-process steps run by the `TrainingRunner`. A step that fails ends the job as
 * failed with the step's reason; nothing is retried.
 */
export interface ExportContext {
  readonly runner: TrainingRunner;
  readonly workerScript: string;
  readonly converterScript: string | undefined;
  readonly engineExecutable: string | null;
  readonly now: () => number;
  readonly logger?: { warn(message: string): void };
  jobDirectory(id: string): string;
  finish(id: string, outcome: { error?: string; outputPath?: string; summary?: string }): void;
}


async function fuse(
  context: ExportContext,
  job: TrainingJob,
  python: string,
  input: { modelPath: string; adapterDirectory: string; outputDirectory: string; dequantize: boolean },
): Promise<string | undefined> {
  const config = join(context.jobDirectory(job.id), "fuse.json");
  await writeFile(config, JSON.stringify(input), { mode: 0o600 });
  const result = await context.runner.runStep(job.id, "Fusing the adapter into the model", python, [
    "-E",
    "-s",
    "-B",
    context.workerScript,
    "fuse",
    config,
  ]);
  return ok(result) ? undefined : failure("Fusing", result);
}

/** Fuse: the base model with the adapter, saved as a new MLX model in the models folder. */
export async function runFuseJob(
  context: ExportContext,
  job: TrainingJob,
  python: string,
  input: {
    modelPath: string;
    adapterDirectory: string;
    outputDirectory: string;
    base?: OrvletEngineModel;
    adapterId: string;
    /** Row 2816: the licence check that admitted this job (recorded in the card). */
    licenseCheck?: DerivationLicenseCheck;
    /** Held-out evaluation of the staged output (specs/training-evaluation-v153-row1423.md). */
    evaluation?: { adapter: AdapterRecord; trainingDataDirectory: string; assessment?: PythonAssessment };
  },
): Promise<void> {
  const staging = join(context.jobDirectory(job.id), "model");
  const error = await fuse(context, job, python, { ...input, outputDirectory: staging, dequantize: false });
  if (error) return context.finish(job.id, { error });
  await writeFile(
    join(staging, ".orvlet-model.json"),
    JSON.stringify(
      {
        derivedFrom: { baseModel: input.base?.id, adapter: input.adapterId },
        ...(input.base?.license ? { license: { id: input.base.license.id, name: input.base.license.name, link: input.base.license.link } } : {}),
        createdAt: new Date(context.now()).toISOString(),
      },
      null,
      2,
    ),
  );
  if (await exists(input.outputDirectory)) return context.finish(job.id, { error: `${input.outputDirectory} already exists.` });
  // A failed evaluation never blocks the fuse: the report then carries explicit missing values.
  let report: TrainingEvaluationReport | undefined;
  if (input.evaluation) {
    report = await evaluateTrainingArtifacts({
      runner: context.runner,
      workerScript: context.workerScript,
      python,
      jobId: job.id,
      jobDirectory: context.jobDirectory(job.id),
      trainingDataDirectory: input.evaluation.trainingDataDirectory,
      baseModelId: input.base?.id ?? input.evaluation.adapter.baseModel,
      baseModelPath: input.modelPath,
      adapterDirectory: input.adapterDirectory,
      adapter: input.evaluation.adapter,
      stagedFusedModelPath: staging,
      finalFusedModelPath: input.outputDirectory,
      ...(input.evaluation.assessment ? { assessment: input.evaluation.assessment } : {}),
      ...(context.converterScript ? { converterScript: context.converterScript } : {}),
    }).catch((error: unknown) => {
      context.logger?.warn(`[training] held-out evaluation report of ${job.id} could not be built (${error instanceof Error ? error.name : "unknown"})`);
      return undefined;
    });
  }
  await moveInto(staging, input.outputDirectory);
  let finalReport: TrainingEvaluationReport | undefined;
  if (report) {
    try {
      const final = await bindTrainingEvaluationToFinalModel(report, input.outputDirectory);
      await persistTrainingEvaluationReport(final, input.adapterDirectory, input.outputDirectory);
      finalReport = final;
    } catch (error) {
      context.logger?.warn(`[training] held-out evaluation report of ${job.id} could not be saved (${error instanceof Error ? error.name : "unknown"})`);
    }
  }
  await recordFuseLineage(context, { outputDirectory: input.outputDirectory, base: input.base, adapterId: input.adapterId, adapter: input.evaluation?.adapter, report: finalReport, licenseCheck: input.licenseCheck });
  context.finish(job.id, { outputPath: input.outputDirectory });
}

/** Rename, or copy and remove when the models folder is on another volume (files only, one level). */
async function moveInto(source: string, destination: string): Promise<void> {
  try {
    await rename(source, destination);
  } catch {
    await mkdir(destination, { recursive: true });
    for (const name of await readdir(source)) await copyFile(join(source, name), join(destination, name));
    await rm(source, { recursive: true, force: true });
  }
}

export const GGUF_TYPE: Record<Exclude<GgufQuantization, "F16">, string> = {
  Q2_K: "q2_k",
  Q3_K_M: "q3_k_m",
  Q4_K_M: "q4_k_m",
  Q5_K_M: "q5_k_m",
  Q6_K: "q6_k",
  Q8_0: "q8_0",
};

/** GGUF from an adapter: fuse (16-bit), convert with llama.cpp's script, quantize with the engine. */
export async function runGgufJob(
  context: ExportContext,
  job: TrainingJob,
  python: string | undefined,
  input: {
    quantization: GgufQuantization;
    outputFile: string;
    /** Export of an adapter (needs Python). */
    fuseFrom?: { modelPath: string; adapterDirectory: string };
    /** Quantize-only: an existing 16- or 32-bit GGUF. */
    gguf?: string;
    /** Export of an unquantized Library safetensors model (for example a pruned one) with the converter (needs Python). */
    convertFrom?: { modelPath: string };
    /**
     * Held-out evaluation and reload of the converted 16-bit GGUF (specs/training-evaluation-v153-row1423.md,
     * "GGUF conversion check"); only for an adapter export.
     */
    evaluation?: { adapter: AdapterRecord; trainingDataDirectory: string; baseModelId: string; assessment?: PythonAssessment };
    /** Row 2805: build an importance matrix from this calibration set before quantizing. */
    calibration?: GgufCalibrationSource;
    /** Row 2805: per-tensor type overrides the quantizer applies by pattern. */
    tensorTypes?: readonly GgufTensorTypeOverride[];
    /** Rows 2815-2816: the parent and licence check recorded next to the exported file. */
    lineage?: { parent: OrvletEngineModel; adapterId?: string; licenseCheck?: DerivationLicenseCheck };
  },
): Promise<void> {
  const directory = context.jobDirectory(job.id);
  if (await exists(input.outputFile)) return context.finish(job.id, { error: `${input.outputFile} already exists.` });
  let source = input.gguf;
  let report: TrainingEvaluationReport | undefined;
  let finalReport: TrainingEvaluationReport | undefined;
  // A failed evaluation never blocks the export: the report then carries explicit missing values.
  const complete = async () => {
    if (report && input.fuseFrom) {
      try {
        const final = await bindTrainingEvaluationToFinalGguf(report, input.outputFile);
        await persistTrainingEvaluationReport(final, input.fuseFrom.adapterDirectory, dirname(input.outputFile));
        finalReport = final;
      } catch (error) {
        context.logger?.warn(`[training] held-out evaluation report of ${job.id} could not be saved (${error instanceof Error ? error.name : "unknown"})`);
      }
    }
    if (input.lineage) {
      await recordGgufLineage(context, { outputFile: input.outputFile, parent: input.lineage.parent, quantization: input.quantization, adapterId: input.lineage.adapterId, adapter: input.evaluation?.adapter, report: finalReport, licenseCheck: input.lineage.licenseCheck });
    }
    context.finish(job.id, { outputPath: input.outputFile });
  };
  try {
    if (input.fuseFrom) {
      if (!python) return context.finish(job.id, { error: "GGUF export of an adapter needs the Python add-on." });
      if (!context.converterScript) return context.finish(job.id, { error: "This build does not include llama.cpp's GGUF converter." });
      const fused = join(directory, "fused");
      const fuseError = await fuse(context, job, python, { ...input.fuseFrom, outputDirectory: fused, dequantize: true });
      if (fuseError) return context.finish(job.id, { error: fuseError });
      source = join(directory, "model-f16.gguf");
      const converted = await context.runner.runStep(job.id, "Converting to GGUF (16-bit)", python, [
        "-E",
        "-s",
        "-B",
        context.converterScript,
        fused,
        "--outfile",
        source,
        "--outtype",
        "f16",
      ]);
      if (converted.code !== 0) return context.finish(job.id, { error: failure("Converting to GGUF", converted) });
      if (input.evaluation) {
        report = await evaluateTrainingArtifacts({
          runner: context.runner,
          workerScript: context.workerScript,
          python,
          jobId: job.id,
          jobDirectory: directory,
          trainingDataDirectory: input.evaluation.trainingDataDirectory,
          baseModelId: input.evaluation.baseModelId,
          baseModelPath: input.fuseFrom.modelPath,
          adapterDirectory: input.fuseFrom.adapterDirectory,
          adapter: input.evaluation.adapter,
          stagedFusedModelPath: source,
          finalFusedModelPath: dirname(input.outputFile),
          ...(input.evaluation.assessment ? { assessment: input.evaluation.assessment } : {}),
          converterScript: context.converterScript,
          gguf: { configDirectory: fused, ggufPy: join(dirname(context.converterScript), "gguf-py"), quantization: input.quantization },
        }).catch((error: unknown) => {
          context.logger?.warn(`[training] held-out evaluation report of ${job.id} could not be built (${error instanceof Error ? error.name : "unknown"})`);
          return undefined;
        });
      }
      await rm(fused, { recursive: true, force: true });
    }
    if (input.convertFrom) {
      if (!python) return context.finish(job.id, { error: "GGUF export of a model needs the Python add-on." });
      if (!context.converterScript) return context.finish(job.id, { error: "This build does not include llama.cpp's GGUF converter." });
      source = join(directory, "model-f16.gguf");
      const converted = await context.runner.runStep(job.id, "Converting to GGUF (16-bit)", python, [
        "-E",
        "-s",
        "-B",
        context.converterScript,
        input.convertFrom.modelPath,
        "--outfile",
        source,
        "--outtype",
        "f16",
      ]);
      if (converted.code !== 0) return context.finish(job.id, { error: failure("Converting to GGUF", converted) });
    }
    if (!source) return context.finish(job.id, { error: "Nothing to export." });
    await mkdir(join(input.outputFile, ".."), { recursive: true });
    if (input.quantization === "F16") {
      if (!input.fuseFrom && !input.convertFrom) return context.finish(job.id, { error: "Choose a quantization type (for example Q4_K_M) to quantize an existing GGUF." });
      await moveInto(source, input.outputFile).catch(async () => {
        await copyFile(source!, input.outputFile);
      });
      return await complete();
    }
    if (!context.engineExecutable) return context.finish(job.id, { error: "This build does not include the Orvlet Engine, which quantizes GGUF files." });
    // Row 2805: the importance matrix is built from the chosen calibration set in this job, then read by the quantizer.
    let imatrix: string | undefined;
    if (input.calibration && input.calibration.kind !== "none") {
      const traces = input.calibration.kind === "traces";
      imatrix = join(directory, "calibration.imatrix.gguf");
      const built = await context.runner.runStep(job.id, traces ? "Building the importance matrix from the project's traces" : "Building the importance matrix from the calibration text",
        context.engineExecutable, ["imatrix", "--model", source, traces ? "--traces" : "--text", input.calibration.path, "--output", imatrix, "--context", "512", "--chunks", "24"]);
      if (built.code !== 0) return context.finish(job.id, { error: failure("Building the importance matrix", built) });
    }
    const overrides = input.tensorTypes ?? [];
    const quantized = await context.runner.runStep(job.id, `Quantizing to ${input.quantization}`, context.engineExecutable, [
      "quantize",
      "--input",
      source,
      "--output",
      input.outputFile,
      "--type",
      GGUF_TYPE[input.quantization],
      // A Library GGUF is often already quantized; the person explicitly chose to quantize it again.
      "--allow-requantize",
      ...(imatrix ? ["--imatrix", imatrix] : []),
      ...overrides.flatMap((override) => ["--tensor-type", `${override.pattern}=${override.type}`]),
    ]);
    if (quantized.code !== 0) return context.finish(job.id, { error: failure("Quantizing", quantized) });
    await complete();
  } finally {
    if (input.fuseFrom || input.convertFrom) await rm(join(directory, "model-f16.gguf"), { force: true });
  }
}

/** Creates the managed environment and installs the pinned packages (explicit user action only). */
export async function runEnvironmentJob(
  context: ExportContext,
  job: TrainingJob,
  input: { basePython: string; environment: string; includeGgufConversion: boolean; includeAudioTraining?: boolean; includeDocumentParsers?: boolean; includeSpeechModels?: boolean; networkEnv: Record<string, string> },
  onInstalled: (python: string) => Promise<string | undefined>,
): Promise<void> {
  const created = await context.runner.runStep(job.id, "Creating the environment", input.basePython, ["-m", "venv", "--clear", input.environment]);
  if (created.code !== 0) return context.finish(job.id, { error: failure("Creating the environment", created) });
  const python = join(input.environment, "bin", "python3");
  const installed = await context.runner.runStep(
    job.id,
    "Installing the pinned packages",
    python,
    [
      "-m",
      "pip",
      "install",
      "--no-deps",
      "--only-binary=:all:",
      "--no-input",
      "--disable-pip-version-check",
      ...addonRequirementArguments(addonPackages(input.includeGgufConversion, input.includeAudioTraining ?? false, input.includeDocumentParsers ?? false, input.includeSpeechModels ?? false)),
    ],
    input.networkEnv,
  );
  if (installed.code !== 0) return context.finish(job.id, { error: failure("Installing packages", installed) });
  const problem = await onInstalled(python);
  context.finish(job.id, problem ? { error: problem } : { outputPath: input.environment });
}


const GATED_DOWNLOAD_SCRIPT = "import os, sys\nfrom huggingface_hub import snapshot_download\nsnapshot_download(repo_id=sys.argv[1], local_dir=sys.argv[2], token=os.environ.get('HF_TOKEN') or None)\nprint('done')\n";

/**
 * Downloads one licence-gated speech model from its ORIGINAL repository with the user's own Hugging Face token (row 2923): the add-on's
 * Python runs `huggingface_hub.snapshot_download`; the token reaches it only through the child's environment (never argv or the log). A
 * 401 or 403 ends the job with a `GATED:` error that the card shows as "Needs licence on Hugging Face"; nothing else is tried.
 */
export async function runGatedDownloadJob(
  context: ExportContext,
  job: TrainingJob,
  input: { python: string; repository: string; directory: string; licenseUrl: string; token?: string | undefined; networkEnv: Record<string, string> },
): Promise<void> {
  const result = await context.runner.runStep(
    job.id,
    `Downloading ${input.repository}`,
    input.python,
    ["-I", "-c", GATED_DOWNLOAD_SCRIPT, input.repository, input.directory],
    { ...input.networkEnv, ...(input.token ? { HF_TOKEN: input.token } : {}) },
  );
  if (result.code === 0) return context.finish(job.id, { outputPath: input.directory, summary: `Downloaded ${input.repository}` });
  const output = [...result.lines, result.spawnError ?? ""].join("\n");
  const verdict = classifyGatedDownload(output);
  if (verdict.gated) {
    return context.finish(job.id, {
      error: `${GATED_JOB_ERROR_PREFIX} ${input.repository} needs its licence accepted on Hugging Face (${input.licenseUrl}) and your own access token${verdict.status ? ` (HTTP ${verdict.status})` : ""}.`,
    });
  }
  context.finish(job.id, { error: failure("Downloading the model", result) });
}

/**
 * MLX quantize (specs/train-and-export.md, "MLX quantize"): the engine writes `<output>.partial` and
 * renames it; Main then adds Orvlet's record. No Python.
 */
export async function runMlxQuantizeJob(
  context: ExportContext,
  job: TrainingJob,
  input: {
    base: OrvletEngineModel;
    outputDirectory: string;
    bits: number;
    groupSize: number;
    method?: "uniform" | "oq" | "palette" | "nvfp4" | "jang";
    oqLevel?: MlxOQLevel;
    jangProfile?: MlxJangProfile;
    /** Row 2816: the licence check that admitted this job. */
    licenseCheck?: DerivationLicenseCheck;
    /** Row 3419: optional FM #54 / FM #75 Model Factory admission gates. */
    factoryGates?: QuantizationFactoryGateOptions;
  },
): Promise<void> {
  const factoryVerdict = admitQuantizationFactoryGates(input.factoryGates);
  if (!factoryVerdict.ok) return context.finish(job.id, { error: factoryVerdict.error });
  if (!context.engineExecutable) return context.finish(job.id, { error: "This build does not include the Orvlet Engine, which quantizes MLX models." });
  if (await exists(input.outputDirectory)) return context.finish(job.id, { error: `${input.outputDirectory} already exists.` });
  const method = input.method ?? "uniform";
  if (method === "oq" && (!input.oqLevel || input.jangProfile)) return context.finish(job.id, { error: "Choose one oQ level without a JANG profile." });
  if (method === "jang" && (!input.jangProfile || input.oqLevel)) return context.finish(job.id, { error: "Choose one JANG profile without an oQ level." });
  if (method === "palette" && (input.oqLevel || input.jangProfile || input.bits !== 4 || input.groupSize !== 32)) {
    return context.finish(job.id, { error: "MXFP4 uses its fixed four-bit, group-size-32 format." });
  }
  if (method === "nvfp4" && (input.oqLevel || input.jangProfile || input.bits !== 4 || input.groupSize !== 16)) {
    return context.finish(job.id, { error: "NVFP4 uses its fixed four-bit, group-size-16 format." });
  }
  if (method === "uniform" && (input.oqLevel || input.jangProfile)) return context.finish(job.id, { error: "An oQ level or JANG profile requires its matching method." });
  const args = [
    "quantize-mlx",
    "--input",
    input.base.path,
    "--output",
    input.outputDirectory,
    ...(method === "oq" ? ["--oq-level", input.oqLevel!]
      : method === "palette" ? ["--mode", "mxfp4"]
      : method === "nvfp4" ? ["--mode", "nvfp4"]
      : method === "jang" ? ["--jang-profile", input.jangProfile!]
      : ["--bits", String(input.bits), "--group-size", String(input.groupSize)]),
  ];
  const step = method === "oq" ? `Calibrating and quantizing to oQ${input.oqLevel}`
    : method === "palette" ? "Quantizing to the MXFP4 codebook"
    : method === "nvfp4" ? "Quantizing to NVFP4"
    : method === "jang" ? `Quantizing to JANG ${input.jangProfile}`
    : `Quantizing to ${input.bits} bits`;
  const quantized = await context.runner.runStep(job.id, step, context.engineExecutable, args);
  if (quantized.code !== 0) return context.finish(job.id, { error: failure("Quantizing", quantized) });
  const quantization = method === "oq" ? { method: "oQ", level: input.oqLevel }
    : method === "palette" ? { method: "MXFP4", bits: 4, groupSize: 32 }
    : method === "nvfp4" ? { method: "NVFP4", bits: 4, groupSize: 16 }
    : method === "jang" ? { method: "JANG", profile: input.jangProfile }
    : { bits: input.bits, groupSize: input.groupSize };
  await writeFile(
    join(input.outputDirectory, ".orvlet-model.json"),
    JSON.stringify(
      {
        derivedFrom: { baseModel: input.base.id, quantization },
        ...(input.base.license ? { license: { id: input.base.license.id, name: input.base.license.name, link: input.base.license.link } } : {}),
        createdAt: new Date(context.now()).toISOString(),
      },
      null,
      2,
    ),
  );
  await recordQuantizeLineage(context, {
    outputDirectory: input.outputDirectory, base: input.base, label: `Quantize ${input.base.id} (${step.toLowerCase()})`, licenseCheck: input.licenseCheck,
    recipe: { op: "quantizeMlx", model: input.base.id, bits: input.bits, groupSize: input.groupSize, method, ...(input.oqLevel ? { oqLevel: input.oqLevel } : {}), ...(input.jangProfile ? { jangProfile: input.jangProfile } : {}) },
  });
  context.finish(job.id, { outputPath: input.outputDirectory });
}
