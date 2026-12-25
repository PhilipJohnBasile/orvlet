import { z } from "zod";
import { providerCacheControlsSchema } from "./provider-cache-controls.js";
// Re-exported here so the shared index stays within its line limit.
export * from "./provider-cache-controls.js";

/** Likely explanations, never measurements of a provider's cache. */
export const PROMPT_CACHE_MISS_CAUSES = [
  "model_changed", "system_or_tools_changed", "likely_expired", "other",
] as const;
export const PROMPT_CACHE_MISS_LIMIT = 200;
export const promptCacheMissCauseSchema = z.enum(PROMPT_CACHE_MISS_CAUSES);
export type PromptCacheMissCause = z.infer<typeof promptCacheMissCauseSchema>;
export function promptCacheMissCauseLabel(cause: PromptCacheMissCause): string {
  switch (cause) {
    case "model_changed": return "model or provider changed";
    case "system_or_tools_changed": return "system instructions or tools changed";
    case "likely_expired": return "cache likely expired";
    case "other": return "other or unknown prefix change";
  }
}
export const promptCacheMissUsageSchema = z.object({
  requestId: z.string().min(1).max(512),
  sessionId: z.string().min(1).max(512),
  depth: z.number().int().min(0).max(16),
  agentType: z.string().max(256),
  providerId: z.string().max(512),
  modelId: z.string().max(512),
  recordedAt: z.number().finite().nonnegative(),
  cause: promptCacheMissCauseSchema,
}).strict();
export type PromptCacheMissUsage = z.infer<typeof promptCacheMissUsageSchema>;

export const SESSION_DEBUG_LIMITS = {
  rounds: 200,
  network: 100,
  dedupe: 2000,
  /** Rounds that keep their per-delta gaps (specs/request-timing.md). */
  cadenceRounds: 20,
  cadenceIntervals: 512,
} as const;
export const sessionDebugParamsSchema = z.object({ sessionId: z.string().min(1) }).strict();
const count = z.number().finite().nonnegative();
const debugUsageSchema = z
  .object({
    inputTokens: count.optional(),
    outputTokens: count.optional(),
    totalTokens: count.optional(),
    reasoningTokens: count.optional(),
    cachedInputTokens: count.optional(),
    cachedWriteInputTokens: count.optional(),
  })
  .strict();
/** Gaps between streamed content deltas of one request (specs/request-timing.md). */
export const sessionDebugCadenceSchema = z
  .object({
    deltaCount: count,
    firstDeltaMs: count,
    intervalsMs: z.array(count).max(SESSION_DEBUG_LIMITS.cadenceIntervals).optional(),
    truncated: z.boolean(),
    meanMs: count,
    p50Ms: count,
    p95Ms: count,
    maxMs: count,
    stddevMs: count,
  })
  .strict();
export const sessionDebugTimingSchema = z
  .object({
    admissionWaitMs: count.optional(),
    firstEventMs: count.optional(),
    firstContentMs: count.optional(),
    durationMs: count.optional(),
    cadence: sessionDebugCadenceSchema.optional(),
  })
  .strict();
export const sessionDebugRoundSchema = z
  .object({
    eventKey: z.string(),
    requestId: z.string(),
    /**
     * The provider's own id of this request (`x-request-id`), when it sent one. A local Orvlet Engine
     * sends its request record's id, which pairs the row with a GPU trace (specs/request-timing.md).
     */
    providerRequestId: z.string().min(1).max(256).optional(),
    turnId: z.string().optional(),
    timing: sessionDebugTimingSchema.optional(),
    cacheMissCause: promptCacheMissCauseSchema.optional(),
    /** Cache controls of this physical request (specs/provider-cache-controls.md). */
    cacheControls: providerCacheControlsSchema.optional(),
    requestIndex: count,
    recordedAt: count,
    usage: debugUsageSchema,
    hitRate: count.nullable(),
    generationDurationMs: count.nullable(),
    tokensPerSecond: count.nullable(),
  })
  .strict();
export const sessionDebugNetworkEntrySchema = z
  .object({
    eventKey: z.string(),
    traceId: z.string(),
    recordedAt: count,
    statusType: z.enum([
      "model_request_started",
      "model_request_completed",
      "model_request_failed",
      "model_retry_scheduled",
      "model_stream_stalled",
    ]),
    requestId: z.string().optional(),
    /** The provider's own request id (`x-request-id`) of this attempt, when it answered with one. */
    providerRequestId: z.string().max(256).optional(),
    providerId: z.string().optional(),
    modelId: z.string().optional(),
    providerKind: z.string().optional(),
    transport: z.string().optional(),
    baseURL: z.string().optional(),
    querySource: z.string().optional(),
    queryId: z.string().optional(),
    timestamp: z.string().optional(),
    attempt: count.optional(),
    maxAttempts: count.optional(),
    nextAttempt: count.optional(),
    retryable: z.boolean().optional(),
    statusCode: count.optional(),
    durationMs: count.optional(),
    delayMs: count.optional(),
    idleMs: count.optional(),
    timeoutMs: count.optional(),
    reason: z.string().optional(),
    message: z.string().optional(),
    requestHeaders: z.record(z.string(), z.string()),
    responseHeaders: z.record(z.string(), z.string()),
    requestHeaderCount: count,
    responseHeaderCount: count,
  })
  .strict();
export const sessionDebugSnapshotSchema = z
  .object({
    sessionId: z.string(),
    rounds: z.array(sessionDebugRoundSchema).max(SESSION_DEBUG_LIMITS.rounds),
    networkEntries: z.array(sessionDebugNetworkEntrySchema).max(SESSION_DEBUG_LIMITS.network),
    cache: z
      .object({
        hitRateRequestCount: count,
        totalInputTokens: count,
        totalCacheReadTokens: count,
        hitRate: count.nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type SessionDebugSnapshot = z.infer<typeof sessionDebugSnapshotSchema>;
export type SessionDebugNetworkEntry = z.infer<typeof sessionDebugNetworkEntrySchema>;
export type SessionDebugRound = z.infer<typeof sessionDebugRoundSchema>;
export type SessionDebugTiming = z.infer<typeof sessionDebugTimingSchema>;
export type SessionDebugCadence = z.infer<typeof sessionDebugCadenceSchema>;

/** Minimum decode window (ms) required to report a meaningful tokens/second rate. */
export const MIN_OUTPUT_TPS_DURATION_MS = 50;

/** output token The same source time with the first output to the end of the request; unknown values cannot be replaced by the total time of the request. */
export function calculateOutputTps(
  outputTokens: number | undefined,
  generationDurationMs: number | null,
): number | null {
  if (
    outputTokens === undefined ||
    !Number.isFinite(outputTokens) ||
    outputTokens < 0 ||
    generationDurationMs === null ||
    !Number.isFinite(generationDurationMs) ||
    generationDurationMs < MIN_OUTPUT_TPS_DURATION_MS
  )
    return null;
  const tps = (outputTokens * 1000) / generationDurationMs;
  return Number.isFinite(tps) ? tps : null;
}
