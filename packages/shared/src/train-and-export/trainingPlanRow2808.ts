/**
 * Training job memory and time plan for this Mac (specs/train-memory-time-plan-row-2808.md).
 *
 * Before a job starts: predicted peak memory, step time and total time, and a warning when the job
 * will not fit alongside the running Orvlet Engine. After it ends: the prediction compared with what
 * the run measured. Pure; the effective compute rate is learned from earlier finished jobs on this
 * Mac, and until one exists a labelled default estimate is used.
 */
import { z } from "zod";
import { MODEL_FIT_COMFORTABLE_FRACTION, MODEL_FIT_TIGHT_FRACTION } from "../local-model-fit.js";
import { estimateTrainingMemory, type TrainingHyperparameters, type TrainingModelShape } from "./hyperparameters.js";
import type { TrainingPlan as CanonicalTrainingPlan } from "./studioPlanRow2808.js";

const GIB = 1024 ** 3;
/** Quantized weights carry per-group scales and biases on top of their bits. */
const QUANTIZATION_SCALE_BITS = 0.5;
/** Model load and the final adapter save, as a rate and a floor: a rough prior, replaced by measured phases. */
const LOAD_BYTES_PER_SECOND = 1.5 * GIB;
const FIXED_OVERHEAD_SECONDS = 8;
const MIN_COMPUTE_SECONDS = 1e-3;

/**
 * Sustained training throughput (floating-point operations per second) before any run on this Mac has
 * been measured, by unified memory size as a proxy for the chip class. These are priors, not
 * measurements: the plan says so, and the first finished job replaces them.
 */
export function defaultEffectiveFlops(totalMemoryBytes: number | undefined): number {
  const gib = (totalMemoryBytes ?? 16 * GIB) / GIB;
  if (gib <= 16) return 1.0e12;
  if (gib <= 36) return 2.0e12;
  if (gib <= 64) return 3.5e12;
  return 5.0e12;
}

export const trainingPlanSchema = z.object({
  predictedPeakMemoryBytes: z.number().int().nonnegative(),
  /** Seconds per iteration averaged over the training loop, validation included. */
  predictedStepSeconds: z.number().finite().nonnegative(),
  /** Model load, dataset preparation and final save: the part that does not scale with iterations. */
  predictedFixedSeconds: z.number().finite().nonnegative(),
  predictedTotalSeconds: z.number().finite().nonnegative(),
  iterations: z.number().int().positive(),
  tokensPerStep: z.number().int().positive(),
  /** Floating-point operations of one iteration, so a finished run can teach the next plan. */
  flopsPerStep: z.number().finite().positive(),
  effectiveFlops: z.number().finite().positive(),
  /** Share of the predicted training loop spent on the optimizer steps (the rest is validation passes). */
  computeShareOfLoop: z.number().finite().positive().max(1),
  basis: z.enum(["measured-on-this-mac", "default-estimate"]),
  calibrationJobs: z.number().int().nonnegative(),
  /** Tokens per step assume the longest allowed sequence unless the dataset's mean length was known. */
  tokensAssumeMaxLength: z.boolean(),
  totalMemoryBytes: z.number().int().positive().optional(),
  engine: z.object({ model: z.string().max(2048).optional(), footprintBytes: z.number().int().nonnegative() }).optional(),
  fit: z.object({
    level: z.enum(["fits", "tight", "wont-fit", "unknown"]),
    withEngineLevel: z.enum(["fits", "tight", "wont-fit", "unknown"]),
    warning: z.string().max(1000).optional(),
  }),
});
export type TrainingPlan = z.infer<typeof trainingPlanSchema>;

export interface TrainingPlanInput {
  readonly shape: TrainingModelShape;
  readonly hyperparameters: TrainingHyperparameters;
  readonly totalMemoryBytes?: number;
  /** Mean tokens of one dataset example, when known; otherwise every example is assumed maximum length. */
  readonly meanExampleTokens?: number;
  /** The running Orvlet Engine's physical footprint, when a model is loaded. */
  readonly engine?: { readonly footprintBytes: number; readonly model?: string };
  readonly calibration?: TrainingCalibration;
}

export interface TrainingCalibration {
  readonly effectiveFlops: number;
  readonly jobs: number;
}

/** Parameter count implied by the stored weights. */
export function totalParameters(shape: TrainingModelShape): number {
  const bitsPerParameter = shape.quantizationBits !== undefined ? shape.quantizationBits + QUANTIZATION_SCALE_BITS : (shape.weightBytesPerParameter ?? 2) * 8;
  return (shape.weightsBytes * 8) / bitsPerParameter;
}

function layersTrained(shape: TrainingModelShape, hp: TrainingHyperparameters): number {
  return hp.numLayers === -1 ? shape.layers : Math.min(hp.numLayers, shape.layers);
}

/**
 * FLOPs per processed token: a forward pass over every layer (2 per parameter), the backward pass
 * through the trained layers only (activation gradients, 2 per parameter, and weight gradients for
 * full fine-tuning), and a repeated forward pass of the trained layers with gradient checkpointing.
 */
export function flopsPerToken(shape: TrainingModelShape, hp: TrainingHyperparameters): number {
  const parameters = totalParameters(shape);
  const trainedShare = layersTrained(shape, hp) / shape.layers;
  const weightGradients = hp.fineTuneType === "full" ? 2 : 0;
  const recompute = hp.gradientCheckpointing ? 2 : 0;
  return parameters * (2 + trainedShare * (2 + weightGradients + recompute));
}

function sequencesPerStep(hp: TrainingHyperparameters): number {
  return hp.batchSize * (hp.method === "dpo" ? 2 : hp.method === "grpo" ? hp.grpoGroupSize : 1);
}

type Level = TrainingPlan["fit"]["level"];
function levelOf(requiredBytes: number | undefined, totalBytes: number | undefined): Level {
  if (requiredBytes === undefined || !totalBytes) return "unknown";
  const share = requiredBytes / totalBytes;
  return share <= MODEL_FIT_COMFORTABLE_FRACTION ? "fits" : share <= MODEL_FIT_TIGHT_FRACTION ? "tight" : "wont-fit";
}

const gib = (bytes: number) => `${(bytes / GIB).toFixed(1)} GB`;

/** Seconds as "45 s", "12 min" or "3 h 20 min". */
export function formatPlanDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "unknown";
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 120) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${String(minutes % 60).padStart(2, "0")} min`;
}

export function planTraining(input: TrainingPlanInput): TrainingPlan {
  const { shape, hyperparameters: hp } = input;
  const memory = estimateTrainingMemory(shape, hp, input.totalMemoryBytes);
  const peak = Math.round(memory.requiredBytes ?? 0);
  const tokensAssumeMaxLength = !(input.meanExampleTokens && input.meanExampleTokens > 0);
  const tokensPerSequence = tokensAssumeMaxLength ? hp.maxSequenceLength : Math.min(hp.maxSequenceLength, Math.max(1, Math.round(input.meanExampleTokens!)));
  const tokensPerStep = Math.max(1, sequencesPerStep(hp) * tokensPerSequence);
  const perToken = flopsPerToken(shape, hp);
  const flopsPerStep = perToken * tokensPerStep;
  const calibrated = input.calibration && input.calibration.jobs > 0 && input.calibration.effectiveFlops > 0;
  const effectiveFlops = calibrated ? input.calibration!.effectiveFlops : defaultEffectiveFlops(input.totalMemoryBytes);
  const stepCompute = Math.max(MIN_COMPUTE_SECONDS, flopsPerStep / effectiveFlops);
  // Validation: a forward pass over `validationBatches` batches every `stepsPerEval` steps (and once at the start).
  const validationBatches = hp.validationBatches === -1 ? 25 : hp.validationBatches;
  const validationSeconds = (validationBatches * hp.batchSize * tokensPerSequence * 2 * totalParameters(shape)) / effectiveFlops;
  const validations = Math.floor(hp.iterations / hp.stepsPerEval) + 1;
  const loopSeconds = hp.iterations * stepCompute + validations * validationSeconds;
  const stepSeconds = loopSeconds / hp.iterations;
  const fixed = FIXED_OVERHEAD_SECONDS + shape.weightsBytes / LOAD_BYTES_PER_SECOND;
  const total = loopSeconds + fixed;

  const total$ = input.totalMemoryBytes;
  const level = levelOf(peak, total$);
  const engineBytes = input.engine?.footprintBytes;
  const withEngine = engineBytes !== undefined ? levelOf(peak + engineBytes, total$) : level;
  let warning: string | undefined;
  if (engineBytes !== undefined && total$ && withEngine !== "fits" && withEngine !== "unknown") {
    const engineText = `the running Orvlet Engine${input.engine?.model ? ` (${input.engine.model})` : ""} holds ${gib(engineBytes)}`;
    warning =
      withEngine === "wont-fit"
        ? `This job will not fit alongside the running engine: it needs about ${gib(peak)} at its peak and ${engineText}, together ${gib(peak + engineBytes)} of this Mac's ${gib(total$)}. Unload the engine's model or reduce batch size or sequence length first.`
        : `This job is tight alongside the running engine: about ${gib(peak)} at its peak plus ${engineText}, together ${gib(peak + engineBytes)} of this Mac's ${gib(total$)}. Other apps may be pushed into swap.`;
  } else if (level === "wont-fit" && total$) {
    warning = `This job needs about ${gib(peak)} at its peak, more than this Mac's memory comfortably allows (${gib(total$)}). Reduce batch size or sequence length, or turn on gradient checkpointing.`;
  }
  return {
    predictedPeakMemoryBytes: peak,
    predictedStepSeconds: stepSeconds,
    predictedFixedSeconds: fixed,
    predictedTotalSeconds: total,
    iterations: hp.iterations,
    tokensPerStep,
    flopsPerStep,
    effectiveFlops,
    computeShareOfLoop: Math.min(1, (hp.iterations * stepCompute) / loopSeconds),
    basis: calibrated ? "measured-on-this-mac" : "default-estimate",
    calibrationJobs: calibrated ? input.calibration!.jobs : 0,
    tokensAssumeMaxLength,
    ...(total$ ? { totalMemoryBytes: Math.round(total$) } : {}),
    ...(input.engine ? { engine: { ...(input.engine.model ? { model: input.engine.model } : {}), footprintBytes: Math.round(input.engine.footprintBytes) } } : {}),
    fit: { level, withEngineLevel: withEngine, ...(warning ? { warning } : {}) },
  };
}

/**
 * This estimate plan in the one canonical shape (specs/model-studio-plan-row2808.md, "One canonical plan
 * shape"). Peak, step and total carry over; the basis and fit levels map onto the canonical names (the
 * tight share is the same fraction as the canonical budget); the fit warning, which names the loaded
 * engine model, becomes a canonical warning; the FLOPs provenance fields carry over so a saved job can
 * still teach the next plan. Pure.
 */
export function canonicalPlanFromEstimate(plan: TrainingPlan, parameters?: number): CanonicalTrainingPlan {
  const warnings: string[] = [];
  if (plan.fit.warning) warnings.push(plan.fit.warning);
  if (plan.basis === "default-estimate") warnings.push("No earlier job on this Mac to calibrate from, so the times use a rough default.");
  const computeSeconds = plan.predictedStepSeconds * plan.computeShareOfLoop;
  return {
    ...(parameters !== undefined ? { parameters } : {}),
    predictedPeakBytes: plan.predictedPeakMemoryBytes,
    tokensPerStep: plan.tokensPerStep,
    predictedStepSeconds: plan.predictedStepSeconds,
    predictedTotalSeconds: plan.predictedTotalSeconds,
    throughputBasis: plan.basis === "measured-on-this-mac" ? "measured-history" : "rough-default",
    tokensPerSecond: computeSeconds > 0 ? plan.tokensPerStep / computeSeconds : 1,
    engineFootprintBytes: plan.engine?.footprintBytes ?? 0,
    ...(plan.engine?.model ? { engineModel: plan.engine.model } : {}),
    fitsAlone: plan.fit.level !== "wont-fit",
    fitsWithEngine: plan.fit.withEngineLevel !== "wont-fit",
    warnings,
    flopsPerStep: plan.flopsPerStep,
    effectiveFlops: plan.effectiveFlops,
    computeShareOfLoop: plan.computeShareOfLoop,
    predictedFixedSeconds: plan.predictedFixedSeconds,
    iterations: plan.iterations,
    calibrationJobs: plan.calibrationJobs,
    tokensAssumeMaxLength: plan.tokensAssumeMaxLength,
  };
}

/** The slice of a finished job the planner learns from and the comparison reads. */
export interface PlannedJob {
  readonly kind?: string;
  readonly state?: string;
  readonly iteration?: number;
  readonly iterations?: number;
  readonly peakMemoryBytes?: number;
  readonly trainedSeconds?: number;
  readonly plan?: TrainingPlan;
  readonly memoryProfile?: { readonly phases?: { readonly imports?: number; readonly load?: number; readonly dataset?: number; readonly train?: number; readonly save?: number } };
}

/** Measured seconds of the training loop and of the whole worker, from the profiler's phases. */
function measuredSeconds(job: { readonly memoryProfile?: PlannedJob["memoryProfile"] }): { loop?: number; total?: number } {
  const phases = job.memoryProfile?.phases;
  const loop = phases?.train;
  const parts = [phases?.imports, phases?.load, phases?.dataset, phases?.train, phases?.save];
  const total = loop !== undefined && parts.every((value) => value !== undefined) ? parts.reduce((sum, value) => sum + value!, 0) : undefined;
  return { ...(loop !== undefined ? { loop } : {}), ...(total !== undefined ? { total } : {}) };
}

/**
 * A job's measured training-loop and whole-run seconds from its memory profile phases, for readers that
 * compare a canonical plan with a run whose record has no `trainedSeconds`. Pure.
 */
export function measuredTrainingSeconds(job: { readonly memoryProfile?: PlannedJob["memoryProfile"] }): { loopSeconds?: number; totalSeconds?: number } {
  const { loop, total } = measuredSeconds(job);
  return { ...(loop !== undefined ? { loopSeconds: loop } : {}), ...(total !== undefined ? { totalSeconds: total } : {}) };
}

/** The slice of a finished job the FLOPs calibration can learn from; either plan origin, provenance fields required. */
export interface CalibrationJob {
  readonly kind?: string;
  readonly state?: string;
  readonly iteration?: number;
  readonly plan?: { readonly flopsPerStep?: number; readonly computeShareOfLoop?: number };
  readonly memoryProfile?: PlannedJob["memoryProfile"];
}

/** Iterations a finished run actually trained (an early-stopped run is shorter than planned). */
function iterationsRun(job: { readonly iteration?: number }): number | undefined {
  const done = job.iteration;
  return done !== undefined && done > 0 ? done : undefined;
}

/**
 * The effective compute rate measured on this Mac: the median over finished planned jobs. Either plan
 * origin calibrates, provided the plan carries its FLOPs provenance; plans saved without it are skipped.
 */
export function calibrationFromJobs(jobs: readonly CalibrationJob[]): TrainingCalibration | undefined {
  const rates: number[] = [];
  for (const job of jobs) {
    if (job.kind !== "train" || job.state !== "completed" || !job.plan?.flopsPerStep || !job.plan.computeShareOfLoop) continue;
    const loop = measuredSeconds(job).loop;
    const done = iterationsRun(job);
    if (loop === undefined || loop <= 0 || done === undefined) continue;
    // The measured loop includes validation passes; remove the share the plan attributed to them.
    const rate = (job.plan.flopsPerStep * done) / (loop * job.plan.computeShareOfLoop);
    if (Number.isFinite(rate) && rate > 0) rates.push(rate);
  }
  if (!rates.length) return undefined;
  rates.sort((a, b) => a - b);
  const mid = Math.floor(rates.length / 2);
  return { effectiveFlops: rates.length % 2 ? rates[mid]! : (rates[mid - 1]! + rates[mid]!) / 2, jobs: rates.length };
}

export interface PlanComparisonRow {
  readonly label: "Peak memory" | "Step time" | "Total time";
  readonly predicted: number;
  readonly measured: number;
  /** measured / predicted. */
  readonly ratio: number;
  readonly unit: "bytes" | "seconds";
}

export interface PlanComparison {
  readonly rows: readonly PlanComparisonRow[];
  /** True when the run ended before its planned iterations, so time predictions were scaled to the iterations run. */
  readonly endedEarly: boolean;
  readonly iterationsRun?: number;
  readonly iterationsPlanned: number;
}

/** Prediction against measurement for an ended job; undefined when it has no plan or nothing measured yet. */
export function compareTrainingPlan(job: PlannedJob): PlanComparison | undefined {
  const plan = job.plan;
  if (!plan || job.kind !== "train") return undefined;
  const ended = job.state === "completed" || job.state === "stopped";
  if (!ended) return undefined;
  const rows: PlanComparisonRow[] = [];
  const add = (label: PlanComparisonRow["label"], predicted: number, measured: number | undefined, unit: PlanComparisonRow["unit"]) => {
    if (measured !== undefined && measured > 0 && predicted > 0) rows.push({ label, predicted, measured, ratio: measured / predicted, unit });
  };
  add("Peak memory", plan.predictedPeakMemoryBytes, job.peakMemoryBytes, "bytes");
  const done = iterationsRun(job);
  const { loop, total } = measuredSeconds(job);
  if (done !== undefined && loop !== undefined) add("Step time", plan.predictedStepSeconds, loop / done, "seconds");
  if (done !== undefined && total !== undefined) add("Total time", plan.predictedFixedSeconds + plan.predictedStepSeconds * done, total, "seconds");
  if (!rows.length) return undefined;
  return { rows, endedEarly: done !== undefined && done < plan.iterations, ...(done !== undefined ? { iterationsRun: done } : {}), iterationsPlanned: plan.iterations };
}
