/**
 * Train and export jobs (specs/train-and-export.md, "Fine-tuning" and "Export"): the worker's event
 * stream, the job record Main keeps, and the pure state machine that folds events into it.
 */
import { z } from "zod";
import { trainingPlanSchema } from "./studioPlanRow2808.js";
import { canonicalPlanFromEstimate, trainingPlanSchema as estimatePlanSchema } from "./trainingPlanRow2808.js";
import { trainingFineTuneTypeSchema, trainingHyperparametersSchema, trainingOptimizerSchema } from "./hyperparameters.js";
import { continuedPretrainingReportSchema } from "./continuedPretrainingRow2801.js";
import { vlmJobEvaluationSchema } from "./visionLanguageTrainingV153Row1557.js";
import { vlmGrpoJobEvaluationSchema } from "./visionLanguageGrpoRow1635.js";
import { decisionAdapterReceiptSchema } from "./decisionTrainingV153Row1431.js";
import { mtpHyperparametersSchema, mtpJobSummarySchema } from "./mtpAdapterTrainingRow523.js";
import { recordProfilerFailure, trainingBackendSchema, trainingMemoryProfileSchema, trainingPhaseSecondsSchema, type TrainingMemoryProfile } from "./memoryProfile.js";
import { coremlPalettizeGroupSizeSchema, coremlPalettizeModeSchema, ggufQuantizationSchema, mlxQuantizeBitsSchema, mlxQuantizeGroupSizeSchema } from "./jobQuantization.js";

export * from "./jobQuantization.js";

const finiteOrNull = z.number().finite().nullable();
const reward = z.number().finite().min(0).max(1);

/**
 * What the worker actually made trainable for the selected adapter type and optimizer (row 1555),
 * counted from the loaded model's own parameter tree rather than echoed from the request.
 */
export const trainingModeReportSchema = z.object({
  fineTuneType: trainingFineTuneTypeSchema,
  optimizer: trainingOptimizerSchema,
  trainableParameters: z.number().int().positive(),
  totalParameters: z.number().int().positive(),
  trainableTensors: z.number().int().positive(),
  trainableBytes: z.number().int().nonnegative(),
  /** LoRA/DoRA layers created, and how many of them carry DoRA's magnitude vector. */
  adapterModules: z.number().int().nonnegative(),
  magnitudeModules: z.number().int().nonnegative(),
  trainedLayers: z.number().int().nonnegative(),
  quantizedBase: z.boolean(),
  /** Full fine-tuning of float16 weights trains float32 copies (Adam's update is NaN in float16). */
  float32MasterWeights: z.boolean().optional(),
  /** Row 2802: present when the layers trained with fake quantization; counts come from the worker. */
  qat: z.object({ bits: z.number().int().min(2).max(8), groupSize: z.number().int().positive(), wrappedLayers: z.number().int().nonnegative(), skippedLayers: z.number().int().nonnegative() }).optional(),
});
export type TrainingModeReport = z.infer<typeof trainingModeReportSchema>;

export const earlyStopSummarySchema = z.object({
  patience: z.number().int().positive().max(100),
  minDelta: z.number().finite().min(0).max(10),
  bestIteration: z.number().int().nonnegative().nullable(),
  bestValidLoss: z.number().finite().nullable(),
  validationsSinceBest: z.number().int().nonnegative(),
});
export type EarlyStopSummary = z.infer<typeof earlyStopSummarySchema>;

/** One line of the worker's stdout (orvlet_train.py). */
export const trainingWorkerEventSchema = z.discriminatedUnion("event", [
  trainingModeReportSchema.extend({ event: z.literal("mode") }),
  z.object({
    event: z.literal("dataset"),
    trainExamples: z.number().int().nonnegative(),
    validExamples: z.number().int().nonnegative(),
    trainTokens: z.number().int().nonnegative(),
    validTokens: z.number().int().nonnegative(),
    longestExampleTokens: z.number().int().nonnegative(),
    truncatedExamples: z.number().int().nonnegative(),
  }),
  z.object({
    event: z.literal("started"),
    startIteration: z.number().int().nonnegative().optional(),
    iterations: z.number().int().positive().optional(),
    pid: z.number().int().positive(),
    /** Memory profiler: the backend MLX trains on, or why it could not be read. */
    backend: trainingBackendSchema.optional(),
    backendError: z.string().max(500).optional(),
    /** Memory profiler: imports, model load and dataset seconds of this attempt. */
    phaseSeconds: trainingPhaseSecondsSchema.optional(),
  }),
  z.object({
    event: z.literal("progress"),
    iteration: z.number().int().positive(),
    iterations: z.number().int().positive(),
    trainLoss: finiteOrNull,
    learningRate: z.number().finite(),
    iterationsPerSecond: z.number().finite(),
    tokensPerSecond: z.number().finite(),
    trainedTokens: z.number().int().nonnegative(),
    trainReward: reward.optional(),
    gradientNorm: z.number().finite().nonnegative().optional(),
    gradientNormIteration: z.number().int().positive().optional(),
    /** GRPO: batches skipped so far because every answer group scored the same (no update applied). */
    skippedBatches: z.number().int().nonnegative().optional(),
    peakMemoryBytes: z.number().int().nonnegative(),
    /** MLX's active memory at this report (specs/train-and-export.md, "Memory profiler"). */
    activeMemoryBytes: z.number().int().nonnegative().optional(),
    elapsedSeconds: z.number().nonnegative(),
  }),
  z.object({
    event: z.literal("validation"),
    iteration: z.number().int().nonnegative(),
    validLoss: finiteOrNull.optional(),
    validReward: reward.optional(),
  }),
  z.object({
    event: z.literal("checkpoint"),
    iteration: z.number().int().positive(),
    file: z.string().regex(/^\d{7}_(?:mtp-)?adapters\.safetensors$/u),
    /** True when optimizer, scheduler, RNG and data cursor were saved with the adapter (exact resume). */
    exactState: z.boolean().optional(),
  }),
  /**
   * How a continuation restarted (specs/train-and-export.md, "Exact resume"): exactly from saved full
   * state, or from the adapter alone with a fresh optimizer and the reasons why.
   */
  z.object({
    event: z.literal("resume"),
    mode: z.enum(["exact", "optimizerRestart"]),
    iteration: z.number().int().nonnegative(),
    reasons: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9:]{0,63}$/u)).max(16),
    detail: z.string().max(1000),
  }),
  z.object({ event: z.literal("paused"), iteration: z.number().int().nonnegative() }),
  z.object({ event: z.literal("stopped"), iteration: z.number().int().nonnegative() }),
  z.object({
    event: z.literal("completed"),
    iteration: z.number().int().nonnegative().optional(),
    finalTrainLoss: finiteOrNull.optional(),
    peakMemoryBytes: z.number().int().nonnegative().optional(),
    elapsedSeconds: z.number().nonnegative().optional(),
    /** Memory profiler: training-loop and final-save seconds of this attempt. */
    phaseSeconds: trainingPhaseSecondsSchema.optional(),
    outputDirectory: z.string().max(4096).optional(),
    /** One readable line about the result (Core ML palettization: held-out quality, sizes, plan). */
    summary: z.string().max(4000).optional(),
    /** Why the run ended before its iteration budget (GRPO variance, early stop, or best-checkpoint restore). */
    stopReason: z.enum(["noRewardVariance", "validationNoImprovement", "earlyStop", "bestRestored"]).optional(),
    /** Row 2811: the early-stop evidence (patience, minimum gain, best held-out loss), when reported. */
    earlyStop: earlyStopSummarySchema.optional(),
    /** Row 2811: the held-out evaluation the early stop kept (its iteration and loss). */
    bestIteration: z.number().int().nonnegative().optional(),
    bestValidLoss: z.number().finite().optional(),
    /** Row 2801: held-out loss before and after on the new domain and the replay set. */
    pretrain: continuedPretrainingReportSchema.optional(),
  }),
  z.object({ event: z.literal("error"), message: z.string().max(4096) }),
]).superRefine((event, context) => {
  if (event.event === "validation" && (event.validLoss === undefined || event.validLoss === null) && event.validReward === undefined) {
    context.addIssue({ code: "custom", message: "A validation event needs a loss or reward." });
  }
  if (event.event === "progress" && event.gradientNormIteration !== undefined) {
    if (event.gradientNorm === undefined) {
      context.addIssue({ code: "custom", message: "A gradient norm iteration needs a gradient norm." });
    }
    if (event.gradientNormIteration > event.iteration) {
      context.addIssue({ code: "custom", message: "A gradient norm cannot come from a future optimizer update." });
    }
  }
});
export type TrainingWorkerEvent = z.infer<typeof trainingWorkerEventSchema>;

export const trainingJobKindSchema = z.enum(["train", "fuse", "gguf", "quantize", "palettize", "environment", "download", "diffusion", "vlm", "prune", "pretrain", "distill", "mtp", "drafter", "surgery"]);
export type TrainingJobKind = z.infer<typeof trainingJobKindSchema>;

export const trainingJobStateSchema = z.enum([
  "queued",
  "running",
  "pausing",
  "paused",
  "stopping",
  "stopped",
  "restarting",
  "interrupted",
  "completed",
  "failed",
]);
export type TrainingJobState = z.infer<typeof trainingJobStateSchema>;


export const lossPointSchema = z.object({ iteration: z.number().int().nonnegative(), loss: z.number().finite() });
export const gradientNormPointSchema = z.object({ iteration: z.number().int().positive(), value: z.number().finite().nonnegative() });

export const trainingJobSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u),
  kind: trainingJobKindSchema,
  name: z.string().min(1).max(120),
  state: trainingJobStateSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
  /** Each process start gets the next attempt; events of an older attempt are ignored. */
  attempt: z.number().int().nonnegative(),
  detail: z.string().max(4096).optional(),
  // train
  baseModel: z.string().max(2048).optional(),
  adapterId: z.string().max(64).optional(),
  datasetName: z.string().max(512).optional(),
  datasetSHA256: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  hyperparameters: trainingHyperparametersSchema.optional(),
  /** Row 1431: the decision receipt bound at admission, copied into the adapter record on completion. */
  decisionTraining: decisionAdapterReceiptSchema.optional(),
  iteration: z.number().int().nonnegative().optional(),
  iterations: z.number().int().positive().optional(),
  lastCheckpoint: z.number().int().nonnegative().optional(),
  /** The newest checkpoint also holds full optimizer/scheduler/RNG/data-cursor state. */
  lastCheckpointExact: z.boolean().optional(),
  /** Row 2801: held-out loss on the new domain and the replay set; present on a finished continued-pretraining job. */
  pretrain: continuedPretrainingReportSchema.optional(),
  /** How the latest continuation restarted; absent for a job that never resumed. */
  resume: z
    .object({
      mode: z.enum(["exact", "optimizerRestart"]),
      iteration: z.number().int().nonnegative(),
      reasons: z.array(z.string().max(64)).max(16),
      detail: z.string().max(1000),
    })
    .optional(),
  trainLoss: z.array(lossPointSchema).max(2000).optional(),
  validLoss: z.array(lossPointSchema).max(2000).optional(),
  /** Row 2811: why the run ended before its configured iterations, and the held-out-loss evidence. */
  stopReason: z.enum(["noRewardVariance", "validationNoImprovement", "earlyStop", "bestRestored"]).optional(),
  earlyStop: earlyStopSummarySchema.optional(),
  gradientNorm: z.array(gradientNormPointSchema).max(2000).optional(),
  trainReward: reward.optional(),
  validReward: reward.optional(),
  /** GRPO batches skipped because every answer group had identical rewards. */
  skippedBatches: z.number().int().nonnegative().optional(),
  tokensPerSecond: z.number().finite().optional(),
  peakMemoryBytes: z.number().int().nonnegative().optional(),
  /** Memory profiler: active memory at the last report, and the estimate the job started with. */
  activeMemoryBytes: z.number().int().nonnegative().optional(),
  estimatedMemoryBytes: z.number().int().nonnegative().optional(),
  /** Row 2808: the plan the job started with, compared with the run afterwards. The canonical shape
   * (specs/model-studio-plan-row2808.md); an estimate-shaped plan from an older build is normalized on load. */
  plan: z.union([trainingPlanSchema, estimatePlanSchema.transform((plan) => canonicalPlanFromEstimate(plan))]).optional(),
  /** Backend, phase timings, inference memory, pressure and failed readings (saved with the job). */
  memoryProfile: trainingMemoryProfileSchema.optional(),
  /** The adapter type and optimizer the worker applied, and the parameters they made trainable. */
  trainingMode: trainingModeReportSchema.optional(),
  /** The GPU's utilization sampled while the fine-tune runs (in memory only, never saved). */
  gpuUtilization: z.number().min(0).max(100).optional(),
  trainedSeconds: z.number().nonnegative().optional(),
  /** Row 2811: the held-out iteration whose adapter an early stop or restore kept. */
  bestIteration: z.number().int().nonnegative().optional(),
  /** MTP-head adapter jobs (row 523): the worker's settings and what it made trainable. */
  mtpHyperparameters: mtpHyperparametersSchema.optional(),
  mtpTraining: mtpJobSummarySchema.optional(),
  /** Vision-language adapter jobs (row 1557): the independent evaluation's summary. */
  visionLanguage: vlmJobEvaluationSchema.optional(),
  /** GRPO vision-language jobs (row 1635): the independent held-out reward evaluation's summary. */
  visionLanguageGrpo: vlmGrpoJobEvaluationSchema.optional(),
  dataset: z
    .object({
      trainExamples: z.number().int(),
      validExamples: z.number().int(),
      trainTokens: z.number().int(),
      validTokens: z.number().int(),
      longestExampleTokens: z.number().int(),
      truncatedExamples: z.number().int(),
    })
    .optional(),
  // export
  quantization: ggufQuantizationSchema.optional(),
  /** MLX quantize: bits and group size. */
  bits: mlxQuantizeBitsSchema.optional(),
  groupSize: mlxQuantizeGroupSizeSchema.optional(),
  outputPath: z.string().max(4096).optional(),
  step: z.string().max(200).optional(),
  /** Core ML palettization: the mode; `bits` and `groupSize` above are reused (groupSize 0 = per tensor). */
  palettizeMode: coremlPalettizeModeSchema.optional(),
  palettizeGroupSize: coremlPalettizeGroupSizeSchema.optional(),
});
export type TrainingJob = z.infer<typeof trainingJobSchema>;

export const ACTIVE_TRAINING_JOB_STATES: ReadonlySet<TrainingJobState> = new Set(["queued", "running", "pausing", "stopping", "restarting"]);

export function isTrainingJobActive(job: Pick<TrainingJob, "state">): boolean {
  return ACTIVE_TRAINING_JOB_STATES.has(job.state);
}

/** What happened to a job: a worker event, how its process ended, or a user command. */
export type TrainingJobInput =
  | { type: "event"; attempt: number; event: TrainingWorkerEvent }
  | { type: "exit"; attempt: number; code: number | null; signal: string | null; restart: "now" | "later" | "blocked" | "none" }
  | { type: "command"; command: "pause" | "stop" | "resume" }
  | { type: "started"; attempt: number }
  | { type: "interrupted" };

const MAX_POINTS = 2000;

function appendPoint(points: TrainingJob["trainLoss"], iteration: number, loss: number) {
  const next = [...(points ?? []).filter((point) => point.iteration < iteration), { iteration, loss }];
  // Keep every other point of the older half when full, so long runs keep their shape.
  if (next.length <= MAX_POINTS) return next;
  const half = Math.floor(next.length / 2);
  return [...next.slice(0, half).filter((_, index) => index % 2 === 0), ...next.slice(half)];
}

function appendGradientPoint(points: TrainingJob["gradientNorm"], iteration: number, value: number) {
  const next = [...(points ?? []).filter((point) => point.iteration < iteration), { iteration, value }];
  if (next.length <= MAX_POINTS) return next;
  const half = Math.floor(next.length / 2);
  return [...next.slice(0, half).filter((_, index) => index % 2 === 0), ...next.slice(half)];
}

/** A vision-language worker's progress line folded into its job; stale attempts are ignored. */
export function reduceVlmProgress(
  job: TrainingJob,
  progress: { attempt: number; iteration: number; iterations: number; trainLoss: number | null; peakMemoryBytes: number; elapsedSeconds: number },
  now: number,
): TrainingJob {
  if ((job.kind !== "vlm" && job.kind !== "mtp") || progress.attempt !== job.attempt || job.state !== "running") return job;
  return {
    ...job,
    updatedAt: now,
    iteration: progress.iteration,
    iterations: progress.iterations,
    ...(progress.trainLoss !== null ? { trainLoss: appendPoint(job.trainLoss, progress.iteration, progress.trainLoss) } : {}),
    peakMemoryBytes: Math.max(job.peakMemoryBytes ?? 0, progress.peakMemoryBytes),
    trainedSeconds: progress.elapsedSeconds,
  };
}

/**
 * Folds one input into a job. Pure: the supervisor decides restarts (with the shared backoff) and
 * passes the decision in the exit input.
 */
export function reduceTrainingJob(job: TrainingJob, input: TrainingJobInput, now: number): TrainingJob {
  const at = { ...job, updatedAt: now };
  if (input.type === "started") return { ...at, attempt: input.attempt, state: "running" };
  if (input.type === "interrupted") {
    return isTrainingJobActive(job) ? { ...at, state: "interrupted", detail: "Orvlet quit while this job ran. Resume continues from the last checkpoint." } : job;
  }
  if (input.type === "command") {
    if (input.command === "pause") return job.state === "running" && (job.kind === "train" || job.kind === "mtp") ? { ...at, state: "pausing" } : job;
    if (input.command === "stop") return isTrainingJobActive(job) ? { ...at, state: "stopping" } : job;
    // resume
    return ["paused", "interrupted", "failed", "stopped"].includes(job.state) && (job.kind === "train" || job.kind === "vlm" || job.kind === "mtp")
      ? { ...at, state: "queued", detail: undefined }
      : job;
  }
  if (input.attempt !== job.attempt) return job;
  if (input.type === "exit") {
    if (!isTrainingJobActive(job)) return job;
    if (job.state === "stopping") return { ...at, state: "stopped" };
    if (job.state === "pausing") return { ...at, state: "paused" };
    const how = input.signal ? `signal ${input.signal}` : `exit code ${input.code ?? "unknown"}`;
    if (input.restart === "now" || input.restart === "later") {
      return { ...at, state: "restarting", detail: `The worker stopped unexpectedly (${how}); restarting from the last checkpoint.` };
    }
    return {
      ...at,
      state: "failed",
      detail:
        input.restart === "blocked"
          ? `The worker stopped unexpectedly several times (${how}). Resume tries again from the last checkpoint.`
          : (job.detail ?? `The worker stopped unexpectedly (${how}).`),
    };
  }
  const event = input.event;
  switch (event.event) {
    case "mode": {
      const { event: _event, ...report } = event;
      return { ...at, trainingMode: report };
    }
    case "dataset":
      return {
        ...at,
        dataset: {
          trainExamples: event.trainExamples,
          validExamples: event.validExamples,
          trainTokens: event.trainTokens,
          validTokens: event.validTokens,
          longestExampleTokens: event.longestExampleTokens,
          truncatedExamples: event.truncatedExamples,
        },
      };
    case "started": {
      const phases = event.phaseSeconds ? { phases: event.phaseSeconds } : {};
      let memoryProfile: TrainingMemoryProfile | undefined =
        event.backend || event.phaseSeconds ? { ...job.memoryProfile, ...(event.backend ? { backend: event.backend } : {}), ...phases } : job.memoryProfile;
      if (event.backendError) memoryProfile = recordProfilerFailure(memoryProfile, "backend", event.backendError, now);
      return {
        ...at,
        ...(memoryProfile ? { memoryProfile } : {}),
        ...(event.iterations !== undefined ? { iterations: event.iterations } : {}),
        ...(event.startIteration !== undefined ? { iteration: event.startIteration } : {}),
      };
    }
    case "progress":
      return {
        ...at,
        iteration: event.iteration,
        iterations: event.iterations,
        ...(event.trainLoss !== null ? { trainLoss: appendPoint(job.trainLoss, event.iteration, event.trainLoss) } : {}),
        ...(event.trainReward !== undefined ? { trainReward: event.trainReward } : {}),
        ...(event.skippedBatches !== undefined ? { skippedBatches: event.skippedBatches } : {}),
        ...(event.gradientNorm !== undefined
          ? { gradientNorm: appendGradientPoint(job.gradientNorm, event.gradientNormIteration ?? event.iteration, event.gradientNorm) }
          : {}),
        tokensPerSecond: event.tokensPerSecond,
        peakMemoryBytes: Math.max(job.peakMemoryBytes ?? 0, event.peakMemoryBytes),
        ...(event.activeMemoryBytes !== undefined ? { activeMemoryBytes: event.activeMemoryBytes } : {}),
        trainedSeconds: event.elapsedSeconds,
      };
    case "validation":
      return {
        ...at,
        ...(event.validLoss !== undefined && event.validLoss !== null ? { validLoss: appendPoint(job.validLoss, event.iteration, event.validLoss) } : {}),
        ...(event.validReward !== undefined ? { validReward: event.validReward } : {}),
      };
    case "checkpoint":
      return { ...at, lastCheckpoint: event.iteration, lastCheckpointExact: event.exactState === true };
    case "resume":
      return { ...at, resume: { mode: event.mode, iteration: event.iteration, reasons: event.reasons, detail: event.detail } };
    case "paused":
      return { ...at, state: "paused", iteration: event.iteration, detail: "Paused. Resume continues from this checkpoint." };
    case "stopped":
      return { ...at, state: "stopped", iteration: event.iteration };
    case "completed":
      return {
        ...at,
        state: "completed",
        detail:
          event.summary ??
          (event.stopReason === "validationNoImprovement"
            ? earlyStopDetail(event.iteration ?? job.iteration ?? 0, job.iterations, event.earlyStop)
            : event.stopReason === "noRewardVariance"
            ? `Finished early at iteration ${event.iteration ?? job.iteration ?? 0}: every answer group scored the same for ${job.hyperparameters?.grpoUniformBatchLimit ?? 8} consecutive batches, so further steps could not change the adapter. The adapter keeps every update applied.`
            : event.stopReason === "bestRestored"
              ? `Held-out loss bottomed out at iteration ${event.bestIteration ?? "?"}; the saved adapter is that checkpoint, not the last one (iteration ${event.iteration ?? job.iteration ?? 0}).`
            : event.stopReason === "earlyStop"
              ? `Stopped early at iteration ${event.iteration ?? job.iteration ?? 0}: held-out loss did not improve by ${job.hyperparameters?.earlyStopMinDelta ?? 0} for ${job.hyperparameters?.earlyStopPatience ?? 0} evaluations in a row. The adapter keeps the best evaluation (iteration ${event.bestIteration ?? "?"}, held-out loss ${event.bestValidLoss?.toFixed(4) ?? "?"}).`
              : undefined),
        ...(event.stopReason ? { stopReason: event.stopReason } : {}),
        ...(event.earlyStop ? { earlyStop: event.earlyStop } : {}),
        ...(event.bestIteration !== undefined ? { bestIteration: event.bestIteration } : {}),
        ...(event.pretrain ? { pretrain: event.pretrain } : {}),
        ...(event.iteration !== undefined ? { iteration: event.iteration } : {}),
        ...(event.peakMemoryBytes !== undefined ? { peakMemoryBytes: Math.max(job.peakMemoryBytes ?? 0, event.peakMemoryBytes) } : {}),
        ...(event.elapsedSeconds !== undefined ? { trainedSeconds: event.elapsedSeconds } : {}),
        ...(event.phaseSeconds ? { memoryProfile: { ...job.memoryProfile, phases: { ...job.memoryProfile?.phases, ...event.phaseSeconds } } } : {}),
      };
    case "error":
      return { ...at, state: "failed", detail: event.message };
  }
}

/** The readable stop reason for a run that ended on held-out loss (row 2811). */
export function earlyStopDetail(iteration: number, total: number | undefined, summary: EarlyStopSummary | undefined): string {
  const of = total ? ` of ${total}` : "";
  if (!summary) return `Stopped early at iteration ${iteration}${of}: held-out loss stopped improving.`;
  const best = summary.bestValidLoss === null ? "" : ` The best held-out loss was ${summary.bestValidLoss.toFixed(3)}${summary.bestIteration === null ? "" : ` at iteration ${summary.bestIteration}`}.`;
  const delta = summary.minDelta > 0 ? ` by at least ${summary.minDelta}` : "";
  return `Stopped early at iteration ${iteration}${of}: held-out loss did not improve${delta} for ${summary.patience} validations in a row.${best} The adapter keeps every update applied up to the stop.`;
}

const RESUME_REASON_TEXT: Record<string, string> = {
  noTrainingState: "this checkpoint holds the adapter only (older job or older Orvlet)",
  incompleteCheckpoint: "the saved training state was incomplete or did not match its recorded digests",
  "drift:baseModel": "the base model changed since the checkpoint",
  "drift:tokenizer": "the tokenizer changed since the checkpoint",
  "drift:data": "the training data changed since the checkpoint",
  "drift:objective": "the training settings changed since the checkpoint",
  optimizerLayout: "the saved optimizer state does not match this optimizer or parameter set",
  rngMismatch: "the random stream could not be reproduced on this MLX build",
  unsupportedMethod: "this training loop cannot carry full state; it keeps adapter-only checkpoints",
};

/**
 * What the Jobs list says about how a continuation restarted. An exact resume restored optimizer
 * moments, scheduler, random stream and data position; anything else is stated as a fresh-optimizer
 * continuation with its reasons, never presented as an exact resume.
 */
export function trainingResumeLabel(job: Pick<TrainingJob, "resume">): { mode: "exact" | "optimizerRestart"; text: string } | undefined {
  const resume = job.resume;
  if (!resume) return undefined;
  if (resume.mode === "exact") {
    return { mode: "exact", text: `Exact resume from iteration ${resume.iteration}: optimizer, scheduler, random stream and data position restored.` };
  }
  const reasons = resume.reasons.map((reason) => RESUME_REASON_TEXT[reason] ?? reason);
  return {
    mode: "optimizerRestart",
    text: `Continued from the adapter at iteration ${resume.iteration} with a fresh optimizer (not an exact resume)${reasons.length ? `: ${reasons.join("; ")}` : ""}.`,
  };
}
