/**
 * Pure ground-truth architecture, parameter, memory and LR schedule math for Orvlet's TinyGPT
 * scratch pretraining worker (`packages/desktop/native/train-worker/orvlet_pretrain_row1564.py`).
 *
 * Every formula matches `TinyGPT` exactly:
 *   - Weight-tied token embeddings (`tokens.weight` shared with `tokens.as_linear`)
 *   - Learned positional embeddings (`positions.weight`: contextLength x dModel)
 *   - L pre-norm RMSNorm transformer blocks, bias-free fused QKV + output projection,
 *     bias-free 2-layer GELU FFN (`dModel -> feedForward -> dModel`)
 *   - Final RMSNorm (`dModel`)
 *   - Trained in fp32 with AdamW, linear warmup then cosine decay to 0.1 * peak LR.
 */

export interface ScratchModelConfig {
  readonly contextLength: number;
  readonly dModel: number;
  readonly layers: number;
  readonly heads: number;
  readonly feedForward: number;
  readonly vocabSize: number;
}

export interface ScratchPreset {
  readonly id: "nano" | "micro" | "small" | "studio-max";
  readonly label: string;
  readonly tagline: string;
  readonly config: ScratchModelConfig;
  readonly defaultSteps: number;
  readonly defaultBatchSize: number;
  readonly defaultLearningRate: number;
}

export const SCRATCH_PRESETS: readonly ScratchPreset[] = [
  {
    id: "nano",
    label: "Nano",
    tagline: "Fast smoke test & toy corpora",
    config: { contextLength: 128, dModel: 64, layers: 2, heads: 4, feedForward: 256, vocabSize: 384 },
    defaultSteps: 400,
    defaultBatchSize: 16,
    defaultLearningRate: 0.003,
  },
  {
    id: "micro",
    label: "Micro",
    tagline: "Structured text & notation",
    config: { contextLength: 256, dModel: 128, layers: 4, heads: 4, feedForward: 512, vocabSize: 1024 },
    defaultSteps: 1200,
    defaultBatchSize: 16,
    defaultLearningRate: 0.002,
  },
  {
    id: "small",
    label: "Small",
    tagline: "Domain-specific language models",
    config: { contextLength: 512, dModel: 256, layers: 6, heads: 8, feedForward: 1024, vocabSize: 2048 },
    defaultSteps: 2400,
    defaultBatchSize: 8,
    defaultLearningRate: 0.001,
  },
  {
    id: "studio-max",
    label: "Studio Max",
    tagline: "Largest schema-bounded local build",
    config: { contextLength: 1024, dModel: 512, layers: 8, heads: 8, feedForward: 2048, vocabSize: 4096 },
    defaultSteps: 4000,
    defaultBatchSize: 4,
    defaultLearningRate: 0.0006,
  },
] as const;

export const SCRATCH_BOUNDS = {
  vocabSize: { min: 260, max: 4096 },
  contextLength: { min: 16, max: 1024 },
  dModel: { min: 16, max: 512 },
  layers: { min: 1, max: 8 },
  heads: { min: 1, max: 16 },
  feedForward: { min: 16, max: 2048 },
  steps: { min: 1, max: 20_000 },
  batchSize: { min: 1, max: 64 },
} as const;

export interface ParameterBreakdown {
  readonly embeddings: number;
  readonly attention: number;
  readonly feedForward: number;
  readonly norms: number;
  readonly total: number;
  readonly headDim: number;
}

/** Exact parameter count matching `TinyGPT` in `orvlet_pretrain_row1564.py`. */
export function computeTinyGptParams(config: ScratchModelConfig): ParameterBreakdown {
  const { vocabSize: V, contextLength: T, dModel: d, layers: L, heads: H, feedForward: dFf } = config;
  const embeddings = (V + T) * d;
  const attention = 4 * L * d * d;
  const feedForward = 2 * L * d * dFf;
  const norms = (2 * L + 1) * d;
  const total = embeddings + attention + feedForward + norms;
  return {
    embeddings,
    attention,
    feedForward,
    norms,
    total,
    headDim: H > 0 ? Math.floor(d / H) : d,
  };
}

export interface TrainingMemoryEstimate {
  /** fp32 model weights (4P bytes). */
  readonly weightsBytes: number;
  /** fp32 gradients (4P bytes). */
  readonly gradientsBytes: number;
  /** AdamW fp32 first + second moments (8P bytes). */
  readonly optimizerBytes: number;
  /** Weights + gradients + AdamW state (16P bytes). */
  readonly staticTrainingBytes: number;
  /** Analytical activation working set per step (estimate; MLX lazy graph may fuse/overlap). */
  readonly estimatedActivationBytes: number;
  /** Static training state + analytical activation estimate. */
  readonly estimatedPeakTrainingBytes: number;
  /** Weights + optimizer checkpoint on disk (~12P bytes). */
  readonly checkpointDiskBytes: number;
  /** Single-sequence full-context fp32 inference KV cache (8 * L * T * d). */
  readonly kvCacheBytes: number;
  /** Total tokens seen across all optimizer steps (`steps * batchSize * contextLength`). */
  readonly tokensSeen: number;
  /** Ratio of tokens seen to trainable parameters. */
  readonly tokensPerParam: number;
}

export function estimateTinyGptMemory(
  config: ScratchModelConfig,
  training: { readonly steps: number; readonly batchSize: number },
): TrainingMemoryEstimate {
  const params = computeTinyGptParams(config);
  const P = params.total;
  const { vocabSize: V, contextLength: T, dModel: d, layers: L, heads: H, feedForward: dFf } = config;
  const B = Math.max(1, training.batchSize);
  const steps = Math.max(1, training.steps);

  const weightsBytes = 4 * P;
  const gradientsBytes = 4 * P;
  const optimizerBytes = 8 * P;
  const staticTrainingBytes = 16 * P;
  const estimatedActivationBytes = 4 * B * T * (L * (4 * d + dFf + H * T) + V);
  const estimatedPeakTrainingBytes = staticTrainingBytes + estimatedActivationBytes;
  const checkpointDiskBytes = 12 * P;
  const kvCacheBytes = 8 * L * T * d;
  const tokensSeen = steps * B * T;
  const tokensPerParam = P > 0 ? tokensSeen / P : 0;

  return {
    weightsBytes,
    gradientsBytes,
    optimizerBytes,
    staticTrainingBytes,
    estimatedActivationBytes,
    estimatedPeakTrainingBytes,
    checkpointDiskBytes,
    kvCacheBytes,
    tokensSeen,
    tokensPerParam,
  };
}

/** All schema-valid head counts (1..16) that evenly divide `dModel`. */
export function validHeadCounts(dModel: number): number[] {
  const safeD = Math.max(1, Math.floor(dModel));
  const divisors: number[] = [];
  for (let h = SCRATCH_BOUNDS.heads.min; h <= SCRATCH_BOUNDS.heads.max; h += 1) {
    if (safeD % h === 0) divisors.push(h);
  }
  return divisors.length > 0 ? divisors : [1];
}

/** Pick the valid head count closest to `current` when `dModel` changes. */
export function nearestValidHeadCount(dModel: number, current: number): number {
  const options = validHeadCounts(dModel);
  if (options.includes(current)) return current;
  return options.reduce((best, candidate) =>
    Math.abs(candidate - current) < Math.abs(best - current) ? candidate : best,
  );
}

/** Returns matching preset id if `config` matches one of the 4 presets, else `"custom"`. */
export function matchScratchPreset(config: ScratchModelConfig): ScratchPreset["id"] | "custom" {
  const hit = SCRATCH_PRESETS.find(
    (preset) =>
      preset.config.contextLength === config.contextLength &&
      preset.config.dModel === config.dModel &&
      preset.config.layers === config.layers &&
      preset.config.heads === config.heads &&
      preset.config.feedForward === config.feedForward &&
      preset.config.vocabSize === config.vocabSize,
  );
  return hit ? hit.id : "custom";
}

/** Multi-point validation cadence (~12 eval points per run, schema-bounded 1..5000). */
export function recommendedEvalEvery(steps: number): number {
  const safe = Math.max(1, Math.floor(steps));
  if (safe <= 6) return 1;
  return Math.max(1, Math.min(5000, Math.round(safe / 12)));
}

/** Checkpoint cadence (~3 checkpoints per run, schema-bounded 1..20000). */
export function recommendedCheckpointEvery(steps: number): number {
  const safe = Math.max(1, Math.floor(steps));
  if (safe <= 3) return safe;
  return Math.max(1, Math.min(20_000, Math.round(safe / 3)));
}

export interface LrSchedulePoint {
  readonly step: number;
  readonly lr: number;
}

/** Exact warmup + cosine decay schedule matching `orvlet_pretrain_row1564.py` (floor = 0.1 * peakLr). */
export function computeLrAtStep(step: number, totalSteps: number, warmupSteps: number, peakLr: number): number {
  const safeTotal = Math.max(1, totalSteps);
  const safeWarmup = Math.max(0, Math.min(warmupSteps, safeTotal));
  const clampedStep = Math.max(0, Math.min(step, safeTotal));
  if (safeWarmup > 0 && clampedStep < safeWarmup) {
    return peakLr * ((clampedStep + 1) / safeWarmup);
  }
  const decaySpan = Math.max(1, safeTotal - safeWarmup);
  const progress = Math.min(1, Math.max(0, (clampedStep - safeWarmup) / decaySpan));
  const cosine = 0.5 * (1 + Math.cos(Math.PI * progress));
  return peakLr * (0.1 + 0.9 * cosine);
}

export function lrSchedulePoints(
  totalSteps: number,
  warmupSteps: number,
  peakLr: number,
  sampleCount = 48,
): LrSchedulePoint[] {
  const safeTotal = Math.max(1, Math.floor(totalSteps));
  const count = Math.max(2, Math.min(sampleCount, safeTotal + 1));
  const points: LrSchedulePoint[] = [];
  for (let i = 0; i < count; i += 1) {
    const step = i === count - 1 ? safeTotal : Math.round((i / (count - 1)) * safeTotal);
    points.push({ step, lr: computeLrAtStep(step, safeTotal, warmupSteps, peakLr) });
  }
  return points;
}

export function formatCompactCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(count >= 10_000_000 ? 1 : 2)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(count >= 100_000 ? 1 : 1)}K`;
  return String(count);
}
