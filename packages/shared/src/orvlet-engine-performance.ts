import { z } from "zod";

/**
 * GGUF performance controls and adaptive draft length
 * (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md). The engine also checks
 * `cpuThreads` against this Mac's physical cores.
 */
export const ORVLET_ENGINE_GPU_LAYERS = { min: 0, max: 1024 } as const;
/** Row 2452: the Mac GPU power cap while a model's requests run, in watts. */
export const ORVLET_ENGINE_POWER_LIMIT_WATTS = { min: 2, max: 1000 } as const;
export const ORVLET_ENGINE_CPU_THREADS = { min: 1, max: 1024 } as const;
export const ORVLET_ENGINE_DRAFT_MIN_PROBABILITY = { min: 0.01, max: 0.99 } as const;
/** Row 2484: device cache for routed experts of a streamed MoE GGUF, 64 MiB to 1 TiB. */
export const ORVLET_ENGINE_MOE_CACHE_BYTES = { min: 64 * 1024 * 1024, max: 1_099_511_627_776 } as const;
export const ORVLET_ENGINE_DRAFT_MIN_TOKENS = { min: 0, max: 8, default: 1 } as const;
export const orvletEngineMmapSchema = z.enum(["auto", "on", "off"]);
export type OrvletEngineMmap = z.infer<typeof orvletEngineMmapSchema>;
export const orvletEnginePerformanceFields = {
  /**
   * Row 2452: cap the Mac's GPU power while this model's requests run, 2–1000 W; absent is no cap.
   * The cap applies only between a request's admission and its release, and never to benchmarks.
   */
  powerLimitWatts: z
    .number()
    .int()
    .min(ORVLET_ENGINE_POWER_LIMIT_WATTS.min)
    .max(ORVLET_ENGINE_POWER_LIMIT_WATTS.max)
    .optional(),
  /** Repeating GGUF layers on Metal; absent is every layer. */
  gpuLayers: z.number().int().min(ORVLET_ENGINE_GPU_LAYERS.min).max(ORVLET_ENGINE_GPU_LAYERS.max).optional(),
  /** llama.cpp worker threads; absent is the engine default. */
  cpuThreads: z.number().int().min(ORVLET_ENGINE_CPU_THREADS.min).max(ORVLET_ENGINE_CPU_THREADS.max).optional(),
  /**
   * Row 2484: bytes of GPU memory for the hottest routed experts of a streamed MoE GGUF; absent
   * keeps today's placement. The engine rounds it down to whole expert layers and refuses a model
   * without routed experts.
   */
  moeCacheBytes: z
    .number()
    .int()
    .min(ORVLET_ENGINE_MOE_CACHE_BYTES.min)
    .max(ORVLET_ENGINE_MOE_CACHE_BYTES.max)
    .optional(),
  mmap: orvletEngineMmapSchema.optional(),
  mlock: z.boolean().optional(),
  /** A draft token below this probability ends the round's draft; absent is a fixed draft length. */
  draftMinContinueProbability: z
    .number()
    .min(ORVLET_ENGINE_DRAFT_MIN_PROBABILITY.min)
    .max(ORVLET_ENGINE_DRAFT_MIN_PROBABILITY.max)
    .optional(),
  /** Draft tokens always proposed before the cut-off applies. */
  draftMinTokens: z
    .number()
    .int()
    .min(ORVLET_ENGINE_DRAFT_MIN_TOKENS.min)
    .max(ORVLET_ENGINE_DRAFT_MIN_TOKENS.max)
    .optional(),
} as const;

/** Why adaptive-draft settings are inconsistent, or null (mirrors the engine's check). */
export function orvletEngineDraftCutoffProblem(options: {
  draftModel?: string | undefined;
  draftTokens?: number | undefined;
  draftMinContinueProbability?: number | undefined;
  draftMinTokens?: number | undefined;
}): string | null {
  if (options.draftMinContinueProbability === undefined && options.draftMinTokens === undefined) return null;
  if (!options.draftModel) return "draftMinContinueProbability and draftMinTokens need a draftModel.";
  if (
    options.draftMinTokens !== undefined &&
    options.draftTokens !== undefined &&
    options.draftMinTokens > options.draftTokens
  ) {
    return "draftMinTokens must not exceed draftTokens.";
  }
  return null;
}

