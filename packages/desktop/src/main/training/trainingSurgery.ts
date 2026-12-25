// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Main's side of model surgery (rows 2786, 2789, 2793; specs/model-surgery-surface.md). One one-shot Python
 * subprocess per request (`orvlet_surgery.py <config.json>`, managed Python, cwd in the job or preview
 * directory outside any repository). A preview returns the validated result inline; a build runs as a
 * stoppable job, never overwrites a folder, and writes the Library sidecar after the engine finished.
 */
import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import {
  MODEL_MERGE_DELTA_METHODS,
  MODEL_MERGE_UNWEIGHTED_METHODS,
  parseSurgeryDriverLines,
  type ModelSurgeryRequest,
  type ModelSurgeryResult,
  type TrainingJob,
} from "@orvlet/shared/train-and-export";
import { exists, failure, type ExportContext } from "./trainingExports.js";
import { trainingChildEnvironment, type StartTrainingProcess } from "./trainingProcess.js";

export interface SurgeryPreviewDeps {
  readonly startProcess: StartTrainingProcess;
  /** The training worker script; the surgery driver sits beside it. */
  readonly workerScript: string;
  readonly env: NodeJS.ProcessEnv;
  /** `{trainingRoot}/surgery-preview` */
  readonly root: string;
}

const driverArguments = (workerScript: string, configPath: string) => ["-E", "-s", "-B", join(dirname(workerScript), "orvlet_surgery.py"), configPath];
const isSurgeryFormat = (model: OrvletEngineModel) => model.kind === "chat" && (model.format === "safetensors" || model.format === "mlx");

function find(models: readonly OrvletEngineModel[], id: string): OrvletEngineModel {
  const model = models.find((item) => item.id === id);
  if (!model) throw new Error(`${id} is not in the Library.`);
  if (!isSurgeryFormat(model)) throw new Error(`${id} is not a safetensors or MLX chat model; model surgery needs one from the Library.`);
  return model;
}

/** The Library models a request names, in request order; refuses unknown ids and unsupported formats. */
export function surgeryModels(request: ModelSurgeryRequest, models: readonly OrvletEngineModel[]): { sources: OrvletEngineModel[]; base?: OrvletEngineModel } {
  const spec = request.surgery;
  if ((spec.kind === "context" || spec.kind === "vocab" || spec.kind === "quantize" || spec.kind === "upcycle") && request.mode === "preview") {
    throw new Error(spec.kind === "upcycle" ? "Upcycling is measured as part of the build; there is no separate preview." : spec.kind === "quantize" ? "Quantization is measured as part of the build; there is no separate preview." : spec.kind === "context" ? "Context extension is measured as part of the build; there is no separate preview." : "A vocabulary edit has no preview; the build runs its round-trip check and refuses on failure.");
  }
  if (spec.kind === "upcycle" && spec.topK > spec.experts) throw new Error("Top-K cannot exceed the expert count.");
  if (spec.kind === "search") {
    if (request.mode === "preview") throw new Error("A merge search is measured as it builds; there is no separate preview.");
    if (new Set(spec.models).size !== spec.models.length) throw new Error("Choose different checkpoints; a model cannot be merged with itself.");
    if (spec.methods.includes("slerp") && spec.models.length !== 2) throw new Error("SLERP interpolates exactly two checkpoints.");
    if (spec.methods.includes("ties") && spec.models.length < 3) throw new Error("TIES uses the first checkpoint as its base and needs at least three checkpoints.");
    return { sources: spec.models.map((id) => find(models, id)) };
  }
  if (spec.kind === "vocab" && spec.operation === "transplant") {
    if (spec.donor === spec.model) throw new Error("Choose a different model as the tokenizer donor.");
    return { sources: [find(models, spec.model)], base: find(models, spec.donor) };
  }
  if (spec.kind === "merge") {
    if (new Set(spec.models).size !== spec.models.length) throw new Error("Choose different checkpoints; a model cannot be merged with itself.");
    const isDelta = MODEL_MERGE_DELTA_METHODS.includes(spec.method);
    if (isDelta && !spec.base) throw new Error(`${spec.method} needs a base checkpoint to form task vectors.`);
    if (!isDelta && spec.base) throw new Error(`${spec.method} takes no base checkpoint.`);
    if (spec.weights && spec.weights.length !== spec.models.length) throw new Error("Give one weight per checkpoint.");
    if (spec.weights && MODEL_MERGE_UNWEIGHTED_METHODS.includes(spec.method)) throw new Error(`${spec.method} defines no per-model weights.`);
    const base = spec.base ? find(models, spec.base) : undefined;
    return { sources: spec.models.map((id) => find(models, id)), ...(base ? { base } : {}) };
  }
  return { sources: [find(models, spec.model)] };
}

/** The driver's config JSON; `outputDirectory` is present for builds only. */
export function buildSurgeryConfig(request: ModelSurgeryRequest, resolved: { sources: readonly OrvletEngineModel[]; base?: OrvletEngineModel }, outputDirectory?: string): Record<string, unknown> {
  const spec = request.surgery;
  const common = { kind: spec.kind, preview: request.mode === "preview", ...(outputDirectory ? { out: outputDirectory } : {}) };
  if (spec.kind === "merge") {
    return { ...common, models: resolved.sources.map((m) => m.path), ...(resolved.base ? { base: resolved.base.path } : {}), method: spec.method, ...(spec.weights ? { weights: spec.weights } : {}), ...(spec.params ? { params: spec.params } : {}) };
  }
  if (spec.kind === "search") {
    const { methods, seed, maxCandidates, maxSeconds, maxMemoryMb, maxLength } = spec;
    return { ...common, models: resolved.sources.map((m) => m.path), dataset: spec.datasetPath, methods, seed, maxCandidates, maxSeconds, maxLength, ...(maxMemoryMb ? { maxMemoryMb } : {}) };
  }
  if (spec.kind === "stack") return { ...common, model: resolved.sources[0]!.path, ranges: spec.ranges };
  if (spec.kind === "context") {
    const { method, factor, length, textPath, minNeedleAccuracy, maxPerplexityRatio, maxPerplexity } = spec;
    return { ...common, model: resolved.sources[0]!.path, method, factor, length, text: textPath, minNeedleAccuracy, ...(maxPerplexityRatio ? { maxPerplexityRatio } : {}), ...(maxPerplexity ? { maxPerplexity } : {}) };
  }
  if (spec.kind === "upcycle") {
    const { experts, topK, routerInit, dataPath, steps, maxLength } = spec;
    return { ...common, model: resolved.sources[0]!.path, experts, topK, routerInit, data: dataPath, steps, maxLength };
  }
  if (spec.kind === "quantize") {
    const { method, bits, groupSize, calibrationPath, calibrationRows, maxLength } = spec;
    return { ...common, model: resolved.sources[0]!.path, method, bits, groupSize, calibration: calibrationPath, calibrationRows, maxLength };
  }
  if (spec.kind === "vocab") {
    return { ...common, operation: spec.operation, model: resolved.sources[0]!.path, ...(spec.operation === "extend" ? { tokens: spec.tokens } : { donor: resolved.base!.path }) };
  }
  return { ...common, model: resolved.sources[0]!.path, dataset: spec.datasetPath, targetLayers: spec.targetLayers, mode: spec.mode, keepFirst: spec.keepFirst, keepLast: spec.keepLast, maxLength: spec.maxLength, healIters: spec.healIters };
}

/** Read-only preview: compatibility check, growth plan or ranking. Aborting stops the subprocess. */
export async function previewSurgery(
  deps: SurgeryPreviewDeps,
  python: string,
  config: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ModelSurgeryResult> {
  await mkdir(deps.root, { recursive: true, mode: 0o700 });
  const stamp = `${Date.now()}-${randomBytes(3).toString("hex")}`;
  const configPath = join(deps.root, `${stamp}.json`);
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  const lines: string[] = [];
  try {
    const child = deps.startProcess({
      command: python,
      args: driverArguments(deps.workerScript, configPath),
      cwd: deps.root,
      env: trainingChildEnvironment(deps.env),
      logFile: join(deps.root, "worker.log"),
      onLine: (line) => {
        if (lines.length < 400) lines.push(line);
      },
    });
    const abort = () => void child.stop({ graceMs: 2000 });
    signal?.addEventListener("abort", abort, { once: true });
    const exit = await child.exited.finally(() => signal?.removeEventListener("abort", abort));
    if (exit.spawnError) throw new Error(`${python} could not be started: ${exit.spawnError}`);
    const folded = parseSurgeryDriverLines(lines);
    if (folded.result && exit.code === 0) return folded.result;
    throw new Error(folded.error ?? `The model surgery worker ended without a result (exit code ${exit.code ?? "unknown"}).`);
  } finally {
    await rm(configPath, { force: true });
  }
}

/** Row 2788: folds the driver's `candidate` lines into a live candidate/score list on the job (newest 60). */
function searchProgress(context: ExportContext, jobId: string, rows: string[]): (line: string) => void {
  return (line) => {
    let event: { event?: unknown; index?: unknown; method?: unknown; weights?: unknown; params?: unknown; score?: unknown; bestScore?: unknown };
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      return;
    }
    if (event.event !== "candidate" || typeof event.index !== "number") return;
    const recipe = Array.isArray(event.weights) ? event.weights.map((w) => Number(w).toFixed(2)).join("/") : JSON.stringify(event.params ?? {});
    const score = typeof event.score === "number" ? event.score.toFixed(4) : "n/a";
    rows.push(`#${event.index + 1} ${String(event.method)} ${recipe}: loss ${score}${typeof event.bestScore === "number" ? ` (best ${event.bestScore.toFixed(4)})` : ""}`);
    context.runner.setProgress(jobId, `Candidate ${event.index + 1}: loss ${score}`, rows.slice(-60).join("\n"));
  };
}

/** Build job: runs the driver, then writes the Library sidecar and the job summary. */
export async function runSurgeryJob(
  context: ExportContext,
  job: TrainingJob,
  python: string,
  input: { request: ModelSurgeryRequest; resolved: { sources: readonly OrvletEngineModel[]; base?: OrvletEngineModel }; outputDirectory: string },
): Promise<void> {
  if (await exists(input.outputDirectory)) return context.finish(job.id, { error: `${input.outputDirectory} already exists.` });
  const config = join(context.jobDirectory(job.id), "surgery.json");
  await writeFile(config, JSON.stringify(buildSurgeryConfig(input.request, input.resolved, input.outputDirectory)), { mode: 0o600 });
  const kind = input.request.surgery.kind;
  const step = { merge: "Merging checkpoints", search: "Searching merge weights on your held-out set", stack: "Stacking layers", prune: "Ranking and removing layers", context: "Extending context and checking at the new length", quantize: "Quantizing and measuring the export", upcycle: "Upcycling to experts and training the routers", vocab: "Editing the vocabulary and checking the round trip" }[kind];
  const candidateRows: string[] = [];
  const progress = searchProgress(context, job.id, candidateRows);
  const result = await context.runner.runStep(job.id, step, python, driverArguments(context.workerScript, config), {}, kind === "search" ? progress : undefined);
  const folded = parseSurgeryDriverLines(result.lines);
  if (!folded.result || result.code !== 0) {
    return context.finish(job.id, { error: folded.error ?? failure("Model surgery", result) });
  }
  const verdict = folded.result.context;
  if (verdict && !verdict.accepted) {
    // A refused extension is a recorded outcome: the engine deleted the candidate and kept only the card.
    return context.finish(job.id, { error: `Context extension refused: ${verdict.reasons.join("; ")}. ${folded.result.lines.join(" ")}`.slice(0, 3900) });
  }
  const quantized = folded.result.quantize;
  if (quantized && !quantized.accepted) {
    // A refused export is a recorded outcome: the exporter deleted the candidate and kept only the numbers.
    return context.finish(job.id, { error: `Quantized export refused: ${quantized.reasons.join("; ")}. ${folded.result.lines.join(" ")}`.slice(0, 3900) });
  }
  if (!(await exists(join(input.outputDirectory, "config.json")))) {
    return context.finish(job.id, { error: "Model surgery ended without writing a model folder." });
  }
  const licence = input.resolved.sources[0]?.license;
  await writeFile(
    join(input.outputDirectory, ".orvlet-model.json"),
    JSON.stringify(
      {
        derivedFrom: { baseModel: input.resolved.sources[0]!.id, surgery: kind, ...(kind === "merge" || kind === "search" ? { mergedWith: input.resolved.sources.slice(1).map((m) => m.id), ...(input.resolved.base ? { base: input.resolved.base.id } : {}) } : kind === "vocab" && input.resolved.base ? { tokenizerDonor: input.resolved.base.id } : {}) },
        ...(licence ? { license: { id: licence.id, name: licence.name, link: licence.link } } : {}),
        createdAt: new Date(context.now()).toISOString(),
      },
      null,
      2,
    ),
  );
  // A search keeps its candidate list in the finished job so the card can still show every scored candidate.
  const summary = [...(kind === "search" ? candidateRows.slice(-60) : []), ...folded.result.lines].join("\n");
  context.finish(job.id, { outputPath: input.outputDirectory, summary: summary.slice(0, 3900) });
}
