import { z } from "zod";
import { estimateTrainingMemory, trainingHyperparametersSchema, type TrainingHyperparameters, type TrainingModelShape } from "./hyperparameters.js";

/**
 * Training job plan for this Mac (row 2808, specs/model-studio-plan-row2808.md): predicted peak memory,
 * step time and total time before a run, a warning when the job cannot sit beside the running engine,
 * and the comparison with what the finished job measured. Pure; Main supplies the shape, the measured
 * history and the engine footprint.
 */

/** Throughput used when no earlier job of this Mac exists: deliberately low and labelled rough. */
export const PLAN_FALLBACK_TOKENS_PER_BILLION_PARAM_SECOND = 600;
const GIB = 1024 ** 3;

export const planHistoryPointSchema = z.object({
  parameters: z.number().positive(),
  tokensPerSecond: z.number().positive(),
  gradientCheckpointing: z.boolean().optional(),
});
export type PlanHistoryPoint = z.infer<typeof planHistoryPointSchema>;

export interface TrainingPlanInput {
  readonly shape: TrainingModelShape;
  readonly hyperparameters: TrainingHyperparameters;
  readonly totalMemoryBytes?: number;
  /** The running engine's physical footprint with a model loaded; undefined or 0 when none. */
  readonly engineFootprintBytes?: number;
  /** The model the running engine holds, when the sampler reported one; named in the engine warning. */
  readonly engineModel?: string;
  /** Measured jobs on this Mac; the nearest by parameter count calibrates throughput. */
  readonly history?: readonly PlanHistoryPoint[];
}

/**
 * The one canonical plan shape (specs/model-studio-plan-row2808.md, "One canonical plan shape"): what the
 * `planTraining` and `estimate` replies carry and what a job record saves. The provenance fields are set
 * only by plans converted from the FLOPs estimate planner (`canonicalPlanFromEstimate`); `parameters` is
 * optional because such a conversion may not carry it. No reader requires the optional fields.
 */
export const trainingPlanSchema = z.object({
  parameters: z.number().positive().optional(),
  predictedPeakBytes: z.number().nonnegative(),
  tokensPerStep: z.number().positive(),
  predictedStepSeconds: z.number().nonnegative(),
  predictedTotalSeconds: z.number().nonnegative(),
  throughputBasis: z.enum(["measured-history", "rough-default"]),
  tokensPerSecond: z.number().positive(),
  engineFootprintBytes: z.number().nonnegative(),
  engineModel: z.string().max(2048).optional(),
  fitsAlone: z.boolean(),
  fitsWithEngine: z.boolean(),
  warnings: z.array(z.string().max(1000)).max(8),
  flopsPerStep: z.number().finite().positive().optional(),
  effectiveFlops: z.number().finite().positive().optional(),
  computeShareOfLoop: z.number().finite().positive().max(1).optional(),
  predictedFixedSeconds: z.number().finite().nonnegative().optional(),
  iterations: z.number().int().positive().optional(),
  calibrationJobs: z.number().int().nonnegative().optional(),
  tokensAssumeMaxLength: z.boolean().optional(),
});

export interface TrainingPlan {
  readonly parameters?: number;
  readonly predictedPeakBytes: number;
  readonly tokensPerStep: number;
  readonly predictedStepSeconds: number;
  readonly predictedTotalSeconds: number;
  readonly throughputBasis: "measured-history" | "rough-default";
  readonly tokensPerSecond: number;
  readonly engineFootprintBytes: number;
  readonly engineModel?: string;
  readonly fitsAlone: boolean;
  readonly fitsWithEngine: boolean;
  readonly warnings: string[];
  readonly flopsPerStep?: number;
  readonly effectiveFlops?: number;
  readonly computeShareOfLoop?: number;
  readonly predictedFixedSeconds?: number;
  readonly iterations?: number;
  readonly calibrationJobs?: number;
  readonly tokensAssumeMaxLength?: boolean;
}

/** Parameters stored in the weights, from their bytes and bits. */
export function planParameterCount(shape: TrainingModelShape): number {
  const bits = shape.quantizationBits ?? (shape.weightBytesPerParameter ?? 2) * 8;
  return Math.max(1, Math.round((shape.weightsBytes * 8) / bits));
}

export function planTrainingJob(input: TrainingPlanInput): TrainingPlan {
  const hp = input.hyperparameters;
  const parameters = planParameterCount(input.shape);
  const memory = estimateTrainingMemory(input.shape, hp, input.totalMemoryBytes);
  const predictedPeakBytes = memory.requiredBytes ?? 0;
  const multiplier = hp.method === "dpo" ? 2 : hp.method === "grpo" ? hp.grpoGroupSize : 1;
  const tokensPerStep = hp.batchSize * multiplier * hp.maxSequenceLength;

  const history = (input.history ?? []).filter((point) => Number.isFinite(point.tokensPerSecond) && point.tokensPerSecond > 0);
  let tokensPerSecond: number;
  let basis: TrainingPlan["throughputBasis"];
  if (history.length > 0) {
    // Throughput falls roughly as 1 / parameters; calibrate from the nearest measured job on this Mac.
    const distance = (point: PlanHistoryPoint) => Math.abs(Math.log(point.parameters / parameters));
    const nearest = history.reduce((best, point) => (distance(point) < distance(best) ? point : best));
    tokensPerSecond = nearest.tokensPerSecond * (nearest.parameters / parameters);
    // A checkpointed run recomputes the forward pass: about a quarter slower.
    if (Boolean(nearest.gradientCheckpointing) !== hp.gradientCheckpointing) tokensPerSecond *= hp.gradientCheckpointing ? 0.75 : 1 / 0.75;
    basis = "measured-history";
  } else {
    tokensPerSecond = (PLAN_FALLBACK_TOKENS_PER_BILLION_PARAM_SECOND * 1e9) / parameters;
    basis = "rough-default";
  }
  const predictedStepSeconds = tokensPerStep / tokensPerSecond;
  const predictedTotalSeconds = predictedStepSeconds * hp.iterations;

  const engine = input.engineFootprintBytes ?? 0;
  // Leave a fifth of memory to macOS and the app, as the shared fit estimate does.
  const budget = input.totalMemoryBytes === undefined ? undefined : input.totalMemoryBytes * 0.8;
  const fitsAlone = budget === undefined || predictedPeakBytes <= budget;
  const fitsWithEngine = budget === undefined || predictedPeakBytes + engine <= budget;
  const warnings: string[] = [];
  if (!fitsAlone) warnings.push(`The predicted peak of ${(predictedPeakBytes / GIB).toFixed(1)} GiB does not fit this Mac's memory budget.`);
  else if (!fitsWithEngine)
    warnings.push(
      `This job will not fit alongside the running engine: it needs about ${(predictedPeakBytes / GIB).toFixed(1)} GiB at its peak and the running Orvlet Engine${input.engineModel ? ` (${input.engineModel})` : ""} holds ${(engine / GIB).toFixed(1)} GiB. Unload the engine's model or reduce batch size or sequence length first.`,
    );
  if (basis === "rough-default") warnings.push("No earlier job on this Mac to calibrate from, so the times use a rough default.");
  return {
    parameters, predictedPeakBytes, tokensPerStep, predictedStepSeconds, predictedTotalSeconds, throughputBasis: basis, tokensPerSecond,
    engineFootprintBytes: engine, ...(input.engineModel ? { engineModel: input.engineModel } : {}), fitsAlone, fitsWithEngine, warnings,
  };
}

export interface PlanComparisonLine {
  readonly label: "Peak memory" | "Step time" | "Total time";
  readonly predicted: number;
  readonly measured?: number;
  /** measured / predicted */
  readonly ratio?: number;
  readonly unit: "bytes" | "seconds";
}

/**
 * The prediction against the measured run: peak memory, mean step time and total time. `trainedSeconds` is
 * the measured training loop; `totalSeconds`, when the caller measured the whole run (the memory profile's
 * phases), is what total time compares against. A run that ended before its planned iterations compares its
 * total against the fixed overhead plus the step prediction for the iterations run, when the plan carries them.
 */
export function comparePlanWithRun(
  plan: Pick<TrainingPlan, "predictedPeakBytes" | "predictedStepSeconds" | "predictedTotalSeconds" | "predictedFixedSeconds" | "iterations">,
  run: { peakMemoryBytes?: number; trainedSeconds?: number; totalSeconds?: number; iterations?: number; iteration?: number },
): PlanComparisonLine[] {
  const steps = run.iteration ?? run.iterations;
  const line = (label: PlanComparisonLine["label"], predicted: number, measured: number | undefined, unit: PlanComparisonLine["unit"]): PlanComparisonLine => ({
    label,
    predicted,
    unit,
    ...(measured !== undefined ? { measured, ...(predicted > 0 ? { ratio: measured / predicted } : {}) } : {}),
  });
  const predictedTotal =
    plan.predictedFixedSeconds !== undefined && plan.iterations !== undefined && steps !== undefined && steps < plan.iterations
      ? plan.predictedFixedSeconds + plan.predictedStepSeconds * steps
      : plan.predictedTotalSeconds;
  return [
    line("Peak memory", plan.predictedPeakBytes, run.peakMemoryBytes, "bytes"),
    line("Step time", plan.predictedStepSeconds, run.trainedSeconds !== undefined && steps ? run.trainedSeconds / steps : undefined, "seconds"),
    line("Total time", predictedTotal, run.totalSeconds ?? run.trainedSeconds, "seconds"),
  ];
}

export const planTrainingRequestSchema = z.object({
  op: z.literal("planTraining"),
  model: z.string().min(1).max(2048),
  hyperparameters: trainingHyperparametersSchema,
});

export const planTrainingRequestSchemas = [planTrainingRequestSchema] as const;
