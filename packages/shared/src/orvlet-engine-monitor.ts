/**
 * The Orvlet Engine monitor's shapes (specs/orvlet-engine.md, "Engine monitor"): live activity,
 * request summaries, metrics, system memory and log entries. Metadata only: no shape here can carry
 * a prompt, a response, a header or a key. Kept apart from `./orvlet-engine`, which Main's process
 * wrapper loads on its own.
 */
import { z } from "zod";
import {
  orvletEngineActivitySchema,
  orvletEngineBandwidthReferenceSchema,
  orvletEngineGpuCaptureStatusSchema,
  orvletEngineStatusSchema,
  orvletEnginePowerSchema,
} from "@orvlet/shared/orvlet-engine";

const byteCount = z.number().int().nonnegative();
const milliseconds = z.number().nonnegative().nullish();


export const orvletEngineRequestSummarySchema = z
  .object({
    id: z.string().max(64),
    time: z.number(),
    method: z.string().max(16),
    route: z.string().max(128),
    model: z.string().max(2048).nullish(),
    status: z.number().int().nullish(),
    outcome: z.enum(["completed", "rejected", "failed", "cancelled"]),
    errorCode: z.string().max(128).nullish(),
    promptTokens: z.number().int().nonnegative().nullish(),
    cachedPromptTokens: z.number().int().nonnegative().nullish(),
    outputTokens: z.number().int().nonnegative().nullish(),
    /** GGUF context shift (specs/orvlet-engine-context-shift.md), when it happened. */
    contextShifts: z.number().int().nonnegative().nullish(),
    discardedTokens: z.number().int().nonnegative().nullish(),
    truncatedPromptTokens: z.number().int().nonnegative().nullish(),
    queueMilliseconds: milliseconds,
    timeToFirstTokenMilliseconds: milliseconds,
    prefillTokensPerSecond: milliseconds,
    generationTokensPerSecond: milliseconds,
    durationMilliseconds: z.number().nonnegative(),
    audioSeconds: z.number().nonnegative().nullish(),
    /** The engine holds this request's measured flow (row 1591). */
    flow: z.boolean().nullish(),
    /** Whether this request ran under batch-invariant MLX mode (row 1691). */
    batchInvariant: z.boolean().nullish(),
    /** Row 2452: the model's GPU power cap, the sampled mean GPU power and energy per output token. */
    gpuPowerLimitWatts: z.number().int().positive().nullish(),
    gpuPowerWatts: z.number().finite().nonnegative().nullish(),
    energyPerTokenMillijoules: z.number().finite().nonnegative().nullish(),
  })
  .passthrough();
export type OrvletEngineRequestSummary = z.infer<typeof orvletEngineRequestSummarySchema>;

/**
 * One served request as a measured flow (specs/orvlet-engine-request-flow-row-1591.md): the
 * request's spans, its measured passes and their model stages, and the reasons for every value the
 * engine did not measure. Metadata only.
 */
const flowMs = z.number().finite().nonnegative();
const flowStageNameSchema = z.string().min(1).max(64);
export const orvletEngineRequestFlowStageTimeSchema = z
  .object({ stage: flowStageNameSchema, ms: flowMs, boundaries: z.number().int().nonnegative() })
  .strict();
export const orvletEngineRequestFlowPassSchema = z
  .object({
    index: z.number().int().nonnegative(),
    phase: z.enum(["prompt", "decode"]),
    tokens: z.number().int().nonnegative(),
    cacheOffset: z.number().int().nonnegative().nullish(),
    startMs: flowMs,
    durationMs: flowMs,
    stages: z.array(orvletEngineRequestFlowStageTimeSchema).max(32),
    spans: z
      .array(z.object({ stage: flowStageNameSchema, layer: z.number().int().nonnegative().nullish(), startMs: flowMs, durationMs: flowMs }).strict())
      .max(8192)
      .nullish(),
  })
  .strict();
export type OrvletEngineRequestFlowPass = z.infer<typeof orvletEngineRequestFlowPassSchema>;
export const orvletEngineRequestFlowSpanSchema = z
  .object({
    id: z.string().min(1).max(64),
    parent: z.string().max(64).nullish(),
    kind: z.enum(["request", "pass", "stage"]),
    name: z.string().min(1).max(128),
    startMs: flowMs,
    durationMs: flowMs,
    tokens: z.number().int().nonnegative().nullish(),
    cacheOffset: z.number().int().nonnegative().nullish(),
  })
  .strict();
export type OrvletEngineRequestFlowSpan = z.infer<typeof orvletEngineRequestFlowSpanSchema>;
const flowCount = z.number().int().nonnegative();
export const orvletEngineRequestFlowSchema = z
  .object({
    object: z.literal("orvlet.request_flow"),
    requestId: z.string().uuid(),
    time: z.number(),
    route: z.string().max(128),
    model: z.string().max(2048).nullish(),
    outcome: z.enum(["completed", "rejected", "failed", "cancelled"]),
    status: z.number().int().nullish(),
    durationMs: flowMs,
    tokens: z
      .object({ prompt: flowCount.nullish(), cachedPrompt: flowCount.nullish(), generated: flowCount.nullish(), outputUpdates: flowCount })
      .strict(),
    metrics: z
      .object({
        timeToFirstTokenMs: flowMs.nullish(),
        decodeTokensPerSecond: flowMs.nullish(),
        storageBytesRead: flowCount.nullish(),
        storagePageIns: flowCount.nullish(),
      })
      .strict(),
    overlapped: z.boolean(),
    spans: z.array(orvletEngineRequestFlowSpanSchema).max(10_000),
    stages: z
      .object({
        architecture: z.string().max(64).nullish(),
        layers: flowCount.nullish(),
        method: z.string().max(512).nullish(),
        passes: z.array(orvletEngineRequestFlowPassSchema).max(65),
        unmeasuredPromptPasses: flowCount.nullish(),
        unavailable: z.string().max(512).nullish(),
        expertCache: z.object({ hits: flowCount, misses: flowCount, readBytes: flowCount, evictions: flowCount }).strict().nullish(),
        expertCacheUnavailable: z.string().max(512).nullish(),
      })
      .strict()
      .nullish(),
    notReported: z.record(z.string().max(64), z.string().max(512)),
  })
  .strict();
export type OrvletEngineRequestFlow = z.infer<typeof orvletEngineRequestFlowSchema>;

/** Model-stage measurement state (row 1591). */
export const orvletEngineRequestFlowStatusSchema = z.object({ armed: z.boolean(), measuring: z.boolean() }).strict();
export type OrvletEngineRequestFlowStatus = z.infer<typeof orvletEngineRequestFlowStatusSchema>;

export const orvletEngineMetricsSchema = z
  .object({
    startedAt: z.number(),
    uptimeSeconds: z.number().nonnegative(),
    totals: z
      .object({
        requests: z.number().int().nonnegative(),
        completed: z.number().int().nonnegative(),
        rejected: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
        cancelled: z.number().int().nonnegative(),
        generationRequests: z.number().int().nonnegative(),
        promptTokens: z.number().int().nonnegative(),
        cachedPromptTokens: z.number().int().nonnegative(),
        outputTokens: z.number().int().nonnegative(),
        promptCacheHits: z.number().int().nonnegative(),
        promptCacheReuseRatio: z.number().min(0).max(1),
      })
      .passthrough(),
    live: orvletEngineActivitySchema,
    lastGenerationTokensPerSecond: milliseconds,
    medianGenerationTokensPerSecond: milliseconds,
    lastTimeToFirstTokenMilliseconds: milliseconds,
    medianTimeToFirstTokenMilliseconds: milliseconds,
    recent: z.array(orvletEngineRequestSummarySchema).max(1024),
  })
  .passthrough();
export type OrvletEngineMetrics = z.infer<typeof orvletEngineMetricsSchema>;

export const orvletEngineSystemMemorySchema = z
  .object({
    physicalBytes: byteCount,
    availableBytes: byteCount.nullish(),
    swapUsedBytes: byteCount.nullish(),
    memoryStatusLevel: z.number().int().min(0).max(100).nullish(),
    metalAllocatedBytes: byteCount.nullish(),
    metalRecommendedWorkingSetBytes: byteCount.nullish(),
  })
  .passthrough();
export type OrvletEngineSystemMemory = z.infer<typeof orvletEngineSystemMemorySchema>;

/** The interval behind an estimate's decode rate (specs/orvlet-engine-effective-bandwidth-v153-row-1110.md). */
export const orvletEngineBandwidthWindowSchema = z
  .object({
    kind: z.enum(["live-request", "last-request"]),
    /** `output-updates`: live, about one per token (GGUF may combine several); `tokens`: the finished request's count. */
    counts: z.enum(["output-updates", "tokens"]),
    decodeTokens: z.number().int().positive(),
    decodeSeconds: z.number().finite().positive(),
  })
  .passthrough();
export type OrvletEngineBandwidthWindow = z.infer<typeof orvletEngineBandwidthWindowSchema>;

const orderedRangeSchema = (minimum: "positive" | "nonnegative", message: string) =>
  z
    .object({
      low: minimum === "positive" ? z.number().finite().positive() : z.number().finite().nonnegative(),
      high: minimum === "positive" ? z.number().finite().positive() : z.number().finite().nonnegative(),
    })
    .refine((range) => range.low <= range.high, { message })
    .passthrough();

/**
 * Native estimate of loaded dense weights read per generated token, with the chip's published peak
 * and the estimate's share of it (rows 1110 and 1228). Every number here is an estimate or a
 * published figure; no memory-traffic counter exists for apps on macOS.
 */
export const orvletEngineBandwidthEstimateSchema = z
  .object({
    chip: z.string().max(128).nullish(),
    gpuCores: z.number().int().positive().max(4096).nullish(),
    peakGBps: orderedRangeSchema("positive", "The published bandwidth peak range must be ordered.").nullish(),
    peakBasis: z.enum(["chip", "configuration", "range"]).nullish(),
    activeWeightBytes: byteCount.nullish(),
    basis: z.enum(["dense", "mixture-of-experts", "no-model"]),
    tokensPerSecond: z.number().finite().nonnegative().nullish(),
    live: z.boolean(),
    effectiveGBps: z.number().finite().nonnegative().nullish(),
    peakShare: orderedRangeSchema("nonnegative", "The share of peak must be ordered.").nullish(),
    window: orvletEngineBandwidthWindowSchema.nullish(),
    reference: orvletEngineBandwidthReferenceSchema.nullish(),
    gpuCounterSets: z.array(z.string().max(128)).max(64).nullish(),
  })
  .superRefine((estimate, context) => {
    const present = (value: unknown) => value !== undefined && value !== null;
    const hasWeightBytes = present(estimate.activeWeightBytes);
    const hasEffectiveRate = present(estimate.effectiveGBps);
    const hasDecodeRate = present(estimate.tokensPerSecond);
    if (estimate.basis === "dense" && !hasWeightBytes) {
      context.addIssue({ code: "custom", path: ["activeWeightBytes"], message: "Dense estimates require loaded weight bytes." });
    }
    if (estimate.basis !== "dense" && (hasWeightBytes || hasEffectiveRate)) {
      context.addIssue({ code: "custom", path: ["basis"], message: "Only dense models can carry an effective weight-bandwidth estimate." });
    }
    if (hasEffectiveRate && !hasDecodeRate) {
      context.addIssue({ code: "custom", path: ["tokensPerSecond"], message: "An effective rate requires measured decode throughput." });
    }
    if (estimate.live && !hasDecodeRate) {
      context.addIssue({ code: "custom", path: ["tokensPerSecond"], message: "A live estimate requires a measured live decode rate." });
    }
    if (present(estimate.peakShare) && (!hasEffectiveRate || !present(estimate.peakGBps))) {
      context.addIssue({ code: "custom", path: ["peakShare"], message: "A share of peak requires an estimate and a published peak." });
    }
    // Older engines send a peak without its basis; a basis without a peak is never valid.
    if (present(estimate.peakBasis) && !present(estimate.peakGBps)) {
      context.addIssue({ code: "custom", path: ["peakBasis"], message: "A peak basis needs the published peak." });
    }
    if (estimate.window) {
      if (!hasDecodeRate) {
        context.addIssue({ code: "custom", path: ["window"], message: "A sampling window belongs to a measured decode rate." });
      }
      if ((estimate.window.kind === "live-request") !== estimate.live) {
        context.addIssue({ code: "custom", path: ["window", "kind"], message: "A live estimate uses the live request's window." });
      }
    }
  });
export type OrvletEngineBandwidthEstimate = z.infer<typeof orvletEngineBandwidthEstimateSchema>;

/**
 * On-demand CPU and best-effort GPU utilization for the local Engine timeline (row 1289). The
 * literals pin each series to its documented counter and confidence; the Neural Engine can only be
 * reported unavailable.
 */
export const orvletEngineResourceUtilizationSchema = z
  .object({
    sampledAt: z.number().finite().nonnegative(),
    cpuPercent: z.number().finite().min(0).max(100).nullish(),
    gpuPercent: z.number().finite().min(0).max(100).nullish(),
    gpuSource: z.literal("ioregistry-best-effort"),
    cpuSource: z.literal("host-processor-info").nullish(),
    cpuWindowSeconds: z.number().finite().positive().nullish(),
    cpuConfidence: z.literal("documented-counter").nullish(),
    gpuConfidence: z.literal("best-effort").nullish(),
    scope: z.literal("system").nullish(),
    neuralEngine: z.literal("unavailable").nullish(),
  })
  .passthrough();
export type OrvletEngineResourceUtilization = z.infer<typeof orvletEngineResourceUtilizationSchema>;

export const orvletEngineLogEntrySchema = z
  .object({
    time: z.string().max(64),
    level: z.enum(["debug", "info", "warn", "error"]),
    event: z.string().max(600),
    fields: z.record(z.string().max(600), z.union([z.string().max(1024), z.number(), z.boolean()])),
  })
  .strict();
export type OrvletEngineLogEntry = z.infer<typeof orvletEngineLogEntrySchema>;

/**
 * Kept prompt caches (specs/orvlet-engine-cache-and-reasoning.md, "Cache statistics and clearing"):
 * counts and partition ids only, never a key, a salt or prompt text.
 */
const count = z.number().int().nonnegative();
export const orvletEnginePromptCachePartitionSchema = z
  .object({
    id: z.string().regex(/^(default|pc-[0-9a-f]{16})$/u),
    retained: z.boolean(),
    tokens: count,
    bytes: byteCount,
    lastUsedAt: z.number().nullish(),
    requests: count,
    hits: count,
    misses: count,
    reusedTokens: count,
    promptTokens: count,
  })
  .passthrough();
export type OrvletEnginePromptCachePartition = z.infer<typeof orvletEnginePromptCachePartitionSchema>;

export const orvletEnginePromptCacheSchema = z
  .object({
    enabled: z.boolean(),
    model: z.string().max(2048).nullish(),
    format: z.string().max(16).nullish(),
    cacheMode: z.string().max(64).nullish(),
    maximumEntries: count,
    entries: count,
    tokens: count,
    bytes: byteCount,
    requests: count,
    hits: count,
    misses: count,
    hitRate: z.number().min(0).max(1).nullish(),
    reusedTokens: count,
    promptTokens: count,
    partitions: z.array(orvletEnginePromptCachePartitionSchema).max(64),
    slots: z
      .object({ count, bytes: byteCount, maximumCount: count, maximumBytes: byteCount })
      .passthrough()
      .nullish(),
  })
  .passthrough();
export type OrvletEnginePromptCache = z.infer<typeof orvletEnginePromptCacheSchema>;

/** The loaded model's tool-call, reasoning and structured-output parsers (`GET /orvlet/parsers`). */
const parserOptionSchema = z
  .object({ value: z.string().max(128), label: z.string().max(256), families: z.array(z.string().max(128)).max(64) })
  .passthrough();
export const orvletEngineParsersSchema = z
  .object({
    loaded: z
      .object({
        model: z.string().max(2048),
        format: z.string().max(16),
        family: z.string().max(128).nullish(),
        toolCalls: z.object({ parser: z.string().max(128).nullish(), supported: z.boolean() }).passthrough(),
        reasoning: z
          .object({
            parser: z.string().max(128),
            start: z.string().max(128).nullish(),
            end: z.array(z.string().max(128)).max(16),
            switchable: z.boolean(),
            alwaysOn: z.boolean(),
            forcedEnd: z.string().max(64),
          })
          .passthrough()
          .nullish(),
        structuredOutput: z
          .object({
            method: z.string().max(64),
            vocabulary: z.string().max(64).nullish(),
            formats: z.array(z.string().max(64)).max(16),
          })
          .passthrough(),
        /** MLX: turn-ending markers the load's architecture rule added (specs/orvlet-engine-architecture-model-patches.md). */
        architecturePatch: z
          .object({ modelType: z.string().max(128), endTokens: z.array(z.string().max(128)).min(1).max(16) })
          .passthrough()
          .nullish(),
      })
      .passthrough()
      .nullish(),
    available: z
      .object({
        toolCalls: z.array(parserOptionSchema).max(128),
        reasoning: z.array(parserOptionSchema).max(64),
        structuredOutput: z.array(parserOptionSchema).max(64),
      })
      .passthrough(),
  })
  .passthrough();
export type OrvletEngineParsers = z.infer<typeof orvletEngineParsersSchema>;

/** The engine's answer to `monitor`. */
export const orvletEngineMonitorSnapshotSchema = z
  .object({
    status: orvletEngineStatusSchema.nullish(),
    metrics: orvletEngineMetricsSchema,
    system: orvletEngineSystemMemorySchema,
    bandwidth: orvletEngineBandwidthEstimateSchema.nullish(),
    resourceUtilization: orvletEngineResourceUtilizationSchema.nullish(),
    /** Metal GPU capture (row 1346); absent from an engine that predates it. */
    gpuCapture: orvletEngineGpuCaptureStatusSchema.nullish(),
    /** Model-stage measurement (row 1591); absent from an engine that predates it. */
    requestFlow: orvletEngineRequestFlowStatusSchema.nullish(),
    logs: z.array(orvletEngineLogEntrySchema).max(500),
    logFile: z.string().max(4096).nullish(),
    power: orvletEnginePowerSchema.nullish(),
    cache: orvletEnginePromptCacheSchema.nullish(),
    parsers: orvletEngineParsersSchema.nullish(),
  })
  .passthrough();
export type OrvletEngineMonitorSnapshot = z.infer<typeof orvletEngineMonitorSnapshotSchema>;
