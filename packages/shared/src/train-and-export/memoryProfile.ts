/**
 * The fine-tune memory profile (specs/train-and-export.md, "Memory profiler", row 1108): what the
 * worker reports about its backend and phases, inference memory measured from the local Orvlet
 * Engine while the fine-tune runs, system memory pressure, and every profiler reading that failed.
 * Saved on the job so it can be compared with the estimates after the run. Pure.
 */
import { z } from "zod";

const bytes = z.number().int().nonnegative();
const seconds = z.number().finite().nonnegative();

/** The MLX backend the worker actually trained on, read inside the worker after loading. */
export const trainingBackendSchema = z.object({
  /** MLX's default device, for example `Device(gpu, 0)`. */
  device: z.string().min(1).max(200),
  /** `mx.metal.is_available()`. */
  metal: z.boolean(),
  deviceName: z.string().max(200).optional(),
  architecture: z.string().max(200).optional(),
  memorySizeBytes: bytes.optional(),
  recommendedWorkingSetBytes: bytes.optional(),
  mlx: z.string().max(64).optional(),
  mlxLm: z.string().max(64).optional(),
});
export type TrainingBackend = z.infer<typeof trainingBackendSchema>;

/** Wall-clock seconds of each worker phase (the last attempt's; a resumed job overwrites them). */
export const trainingPhaseSecondsSchema = z.object({
  /** From the worker's start to the end of importing MLX and mlx-lm. */
  imports: seconds.optional(),
  /** Loading the base model and tokenizer. */
  load: seconds.optional(),
  /** Tokenizing and measuring the dataset. */
  dataset: seconds.optional(),
  /** The training loop (including validation and checkpoints). */
  train: seconds.optional(),
  /** Writing the final adapter. */
  save: seconds.optional(),
});
export type TrainingPhaseSeconds = z.infer<typeof trainingPhaseSecondsSchema>;

export const TRAINING_PROFILER_PROBES = ["backend", "gpu", "inference", "pressure"] as const;
export const trainingProfilerProbeSchema = z.enum(TRAINING_PROFILER_PROBES);
export type TrainingProfilerProbe = z.infer<typeof trainingProfilerProbeSchema>;

export const trainingProfilerFailureSchema = z.object({
  probe: trainingProfilerProbeSchema,
  message: z.string().min(1).max(500),
  /** When it first failed and how often it failed since. */
  at: z.number(),
  count: z.number().int().positive(),
});
export type TrainingProfilerFailure = z.infer<typeof trainingProfilerFailureSchema>;

export const trainingMemoryProfileSchema = z.object({
  backend: trainingBackendSchema.optional(),
  phases: trainingPhaseSecondsSchema.optional(),
  /** Inference memory, measured from the local Orvlet Engine while the fine-tune ran. */
  inference: z
    .object({
      /** Readings taken while the fine-tune ran, and how many of them had a model loaded. */
      samples: z.number().int().nonnegative(),
      overlapSamples: z.number().int().nonnegative(),
      model: z.string().max(2048).optional(),
      /** The engine process's physical footprint: the last and the highest reading. */
      footprintBytes: bytes.optional(),
      peakFootprintBytes: bytes.optional(),
      /** The engine's own memory reservation for what it loaded (its estimate), the highest seen. */
      estimatedBytes: bytes.optional(),
      /** MLX active memory inside the engine, the highest seen. */
      peakMlxActiveBytes: bytes.optional(),
    })
    .optional(),
  /**
   * Both together, at the reading with a model loaded that gave the highest figure. With
   * `combinedBasis` it is the fine-tune's peak so far plus the engine's footprint at that reading (a
   * combined peak). Without it (jobs saved by older builds) it is the fine-tune's MLX *active* memory
   * plus the engine's footprint: a sampled total, not a peak.
   */
  combinedPeakBytes: bytes.optional(),
  /** How `combinedPeakBytes` was measured; absent on older jobs, whose figure is a sampled total. */
  combinedBasis: z.literal("trainingPeakPlusFootprint").optional(),
  /** The fine-tune's estimate plus the engine's reservation at that reading. */
  combinedEstimatedBytes: bytes.optional(),
  /** System memory pressure while the fine-tune ran. */
  pressure: z
    .object({
      samples: z.number().int().nonnegative(),
      /** The engine's pressure level (0 normal, 1 warning, 2 critical), the worst seen. */
      worstLevel: z.number().int().min(0).max(2).optional(),
      /** macOS `kern.memorystatus_level` (percent of memory available), the lowest seen. */
      lowestAvailablePercent: z.number().int().min(0).max(100).optional(),
    })
    .optional(),
  failures: z.array(trainingProfilerFailureSchema).max(TRAINING_PROFILER_PROBES.length).optional(),
});
export type TrainingMemoryProfile = z.infer<typeof trainingMemoryProfileSchema>;

/** One reading of the local inference runtime; `undefined` from a sampler means it is not running. */
export interface InferenceMemorySample {
  readonly model?: string;
  readonly footprintBytes?: number;
  readonly estimatedBytes?: number;
  readonly mlxActiveBytes?: number;
  readonly pressureLevel?: number;
}

/** A reading that either produced a value or failed with a reason the job keeps. */
export type ProfilerReading<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

const max = (a: number | undefined, b: number | undefined) => (a === undefined ? b : b === undefined ? a : Math.max(a, b));
const min = (a: number | undefined, b: number | undefined) => (a === undefined ? b : b === undefined ? a : Math.min(a, b));
const whole = (value: number | undefined) => (value === undefined || !Number.isFinite(value) || value < 0 ? undefined : Math.round(value));
const defined = <T extends Record<string, unknown>>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;

/** Records a failed reading: one entry per probe, the first time kept and later failures counted. */
export function recordProfilerFailure(profile: TrainingMemoryProfile | undefined, probe: TrainingProfilerProbe, message: string, at: number): TrainingMemoryProfile {
  const text = message.trim().slice(0, 500) || "The reading failed without a reason.";
  const failures = [...(profile?.failures ?? [])];
  const index = failures.findIndex((failure) => failure.probe === probe);
  if (index >= 0) failures[index] = { ...failures[index]!, message: text, count: failures[index]!.count + 1 };
  else failures.push({ probe, message: text, at, count: 1 });
  return { ...profile, failures };
}

/**
 * Folds one inference reading taken while the fine-tune runs. `training.peakBytes` is the fine-tune's
 * peak so far (MLX's peak memory is never reset, so it covers the interval since the previous reading)
 * and `training.estimatedBytes` its estimate; the combined peak is that peak plus the engine's
 * footprint, taken only from readings where the engine had a model loaded. An older sampled total
 * (no `combinedBasis`) is replaced, never mixed with a peak.
 */
export function foldInferenceSample(
  profile: TrainingMemoryProfile | undefined,
  sample: InferenceMemorySample,
  training: { peakBytes?: number; estimatedBytes?: number },
): TrainingMemoryProfile {
  const previous = profile?.inference;
  const footprint = whole(sample.footprintBytes);
  const estimated = whole(sample.estimatedBytes);
  const overlap = Boolean(sample.model) && footprint !== undefined;
  const inference = defined({
    samples: (previous?.samples ?? 0) + 1,
    overlapSamples: (previous?.overlapSamples ?? 0) + (overlap ? 1 : 0),
    model: sample.model?.slice(0, 2048) ?? previous?.model,
    footprintBytes: footprint ?? previous?.footprintBytes,
    peakFootprintBytes: max(previous?.peakFootprintBytes, footprint),
    estimatedBytes: max(previous?.estimatedBytes, estimated),
    peakMlxActiveBytes: max(previous?.peakMlxActiveBytes, whole(sample.mlxActiveBytes)),
  });
  const trainingPeak = whole(training.peakBytes);
  const combined = overlap && trainingPeak !== undefined ? trainingPeak + footprint! : undefined;
  const combinedEstimate = overlap && training.estimatedBytes !== undefined && estimated !== undefined ? whole(training.estimatedBytes)! + estimated : undefined;
  const level = sample.pressureLevel;
  const pressure =
    level !== undefined && Number.isInteger(level) && level >= 0 && level <= 2
      ? { ...profile?.pressure, samples: (profile?.pressure?.samples ?? 0) + 1, worstLevel: max(profile?.pressure?.worstLevel, level) }
      : profile?.pressure;
  // The combined estimate is the one taken at the reading that set the combined peak.
  const kept = profile?.combinedBasis ? profile.combinedPeakBytes : undefined;
  const newPeak = combined !== undefined && (kept === undefined || combined >= kept);
  return defined({
    ...profile,
    inference,
    combinedPeakBytes: newPeak ? combined : profile?.combinedPeakBytes,
    combinedBasis: newPeak ? ("trainingPeakPlusFootprint" as const) : profile?.combinedBasis,
    combinedEstimatedBytes: newPeak ? combinedEstimate : profile?.combinedEstimatedBytes,
    pressure,
  });
}

/** Folds one system reading of `kern.memorystatus_level` (percent of memory available). */
export function foldAvailableMemoryPercent(profile: TrainingMemoryProfile | undefined, percent: number): TrainingMemoryProfile {
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) return profile ?? {};
  return {
    ...profile,
    pressure: defined({
      ...profile?.pressure,
      samples: (profile?.pressure?.samples ?? 0) + 1,
      lowestAvailablePercent: min(profile?.pressure?.lowestAvailablePercent, percent),
    }),
  };
}

/** One comparison line of measured memory against its estimate. */
export interface MemoryComparison {
  readonly label: "Training" | "Inference" | "Both together";
  readonly measuredBytes?: number;
  readonly estimatedBytes?: number;
  /** measured / estimated, when both are known. */
  readonly ratio?: number;
  /**
   * Both together on a job saved before the combined peak existed: the highest sampled total of
   * training active memory and engine footprint. Not a peak, so it has no estimate and no ratio.
   */
  readonly sampled?: true;
}

/**
 * Training, inference and the two together, each measured against its own estimate. The combined peak
 * is never below the training peak or the engine's peak footprint: the two together at any moment are
 * at least either one alone, and the training peak can still rise after the last engine reading.
 */
export function compareTrainingMemory(job: { peakMemoryBytes?: number; estimatedMemoryBytes?: number; memoryProfile?: TrainingMemoryProfile }): MemoryComparison[] {
  const row = (label: MemoryComparison["label"], measuredBytes: number | undefined, estimatedBytes: number | undefined): MemoryComparison =>
    defined({ label, measuredBytes, estimatedBytes, ratio: measuredBytes !== undefined && estimatedBytes ? measuredBytes / estimatedBytes : undefined });
  const profile = job.memoryProfile;
  const rows = [row("Training", job.peakMemoryBytes, job.estimatedMemoryBytes)];
  if (profile?.inference?.overlapSamples) rows.push(row("Inference", profile.inference.peakFootprintBytes, profile.inference.estimatedBytes));
  if (profile?.combinedPeakBytes !== undefined) {
    if (profile.combinedBasis) {
      const measured = Math.max(profile.combinedPeakBytes, job.peakMemoryBytes ?? 0, profile.inference?.peakFootprintBytes ?? 0);
      rows.push(row("Both together", measured, profile.combinedEstimatedBytes));
    } else rows.push({ label: "Both together", measuredBytes: profile.combinedPeakBytes, sampled: true });
  }
  return rows;
}
