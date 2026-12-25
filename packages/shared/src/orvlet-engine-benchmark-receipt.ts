import { modelPlanCalibrationTargetSchema, modelPlanCalibrationPointSchema } from "./model-plan-calibration.js";
/**
 * Orvlet Engine benchmark receipts (specs/orvlet-engine-runtime-parity.md, "Benchmark stages").
 *
 * Receipts are written by the engine; these schemas validate what crosses into Main, the Host and
 * the renderer. The separated stage clocks, cache-policy and residency cells and scenario samples
 * are row 1541; `orvlet-engine-runtime.ts` re-exports this module.
 */
import { z } from "zod";
import { orvletEngineAttentionKernelSchema, orvletEngineFlashAttentionSchema } from "./orvlet-engine-attention-kernel.js";
import { orvletEngineMmapSchema } from "./orvlet-engine-performance.js";

/** What a benchmark measures (defaults: the loaded model, 512 prompt tokens, 128 output tokens, 3 runs). */
export const orvletEngineBenchmarkSettingsSchema = z
  .object({
    model: z.string().min(1).max(2048).optional(),
    planCalibration: modelPlanCalibrationTargetSchema.optional(),
    promptTokens: z.number().int().min(16).max(32_768).optional(),
    maxTokens: z.number().int().min(1).max(4096).optional(),
    runs: z.number().int().min(1).max(20).optional(),
    followUp: z.boolean().optional(),
    /** Cold/resident × fresh-KV/reused-KV pairs (specs/orvlet-engine-runtime-parity.md, "Benchmark stages"). */
    pairs: z.boolean().optional(),
    /** Pinned-workload label (`<label> run <n>` nonces); omitted keeps per-run UUIDs. */
    workload: z.string().min(1).max(128).optional(),
    /** Cancel the request after this many output chunks. */
    cancelAfterChunks: z.number().int().min(1).max(4096).optional(),
    /** Declared bench-only fault injection: fail the raw-token pump after this many raw tokens. */
    producerFaultAfterTokens: z.number().int().min(1).max(4096).optional(),
  })
  .strict().superRefine((settings, context) => {
    if (!settings.planCalibration) return;
    for (const [key, value] of Object.entries(settings)) if (!["model", "planCalibration"].includes(key) && value !== undefined)
      context.addIssue({ code: "custom", path: [key], message: "Plan calibration uses the standard benchmark workload only." });
  });
export type OrvletEngineBenchmarkSettings = z.infer<typeof orvletEngineBenchmarkSettingsSchema>;

const finite = z.number().finite();
const count = z.number().int().nonnegative();

export const orvletEngineBenchmarkRunSchema = z
  .object({
    promptTokens: count,
    cachedTokens: count,
    outputTokens: count,
    /** End to end, request accepted to the first visible text. Never labeled pure prefill. */
    timeToFirstTokenMs: finite.nonnegative(),
    /** Pure prompt-processing stage only; null when that stage was not observed on this path. */
    promptTokensPerSecond: finite.nonnegative().nullish(),
    generationTokensPerSecond: finite.nonnegative().nullish(),
    durationMs: finite.nonnegative(),
    followUp: z.boolean().nullish(),
    /** The independently observed stage clocks (specs/orvlet-engine-runtime-parity.md, "Benchmark stages"). */
    stages: z
      .object({
        prepareMs: finite.nonnegative().nullish(),
        prefillMs: finite.nonnegative().nullish(),
        rawFirstTokenMs: finite.nonnegative().nullish(),
        decodeMs: finite.nonnegative().nullish(),
        decodeTokens: count.nullish(),
        producerJoinMs: finite.nonnegative().nullish(),
        endToEndFirstTextMs: finite.nonnegative().nullish(),
        totalMs: finite.nonnegative().nullish(),
        rawTokensObserved: count,
        zeroClockStages: z.array(z.string().max(64)).max(16),
        invalidClockStages: z.array(z.string().max(64)).max(16),
        unobservedStages: z.record(z.string().max(64), z.string().max(256)),
      })
      .nullish(),
    cachePolicy: z.enum(["fresh_kv", "reused_kv"]).nullish(),
    residency: z.enum(["cold", "resident"]).nullish(),
    promptSHA256: z.string().max(64).nullish(),
    cachePolicyMismatch: z.boolean().nullish(),
    decodeTokensPerSecond: finite.nonnegative().nullish(),
  })
  .passthrough();

/** A benchmark receipt: numbers and settings only, never prompt or answer text. */
export const orvletEngineBenchmarkReceiptSchema = z
  .object({
    object: z.literal("orvlet.benchmark"),
    version: z.string().max(64),
    createdAt: z.string().max(64),
    machine: z
      .object({ chip: z.string().max(256), memoryBytes: count, osVersion: z.string().max(256) })
      .passthrough(),
    model: z
      .object({
        id: z.string().max(2048),
        format: z.string().max(32),
        weightsBytes: count,
        contextTokens: count,
        kvBits: z.number().int().positive().max(32),
        flashAttention: orvletEngineFlashAttentionSchema.nullish(),
        /** The kernel that setting resolved to (GGUF; specs/metal-flash-attention-toggle.md). */
        attentionKernel: orvletEngineAttentionKernelSchema.nullish(),
        prefillChunk: z.number().int().positive().max(2048).nullish(),
        draftModel: z.string().max(2048).nullish(),
        draftTokens: z.number().int().positive().max(64).nullish(),
        gpuLayers: z.number().int().nonnegative().max(1024).nullish(),
        offloadedLayers: z.number().int().nonnegative().max(1024).nullish(),
        cpuThreads: z.number().int().positive().max(1024).nullish(),
        mmap: orvletEngineMmapSchema.nullish(),
        mlock: z.boolean().nullish(),
        draftMinContinueProbability: z.number().min(0).max(1).nullish(),
        draftMinTokens: z.number().int().nonnegative().max(8).nullish(),
        draftMeanTokens: z.number().nonnegative().max(64).nullish(),
      })
      .passthrough(),
    settings: z
      .object({
        promptTokens: count,
        maxTokens: count,
        runs: count,
        temperature: finite,
        followUp: z.boolean(),
      })
      .passthrough(),
    runs: z.array(orvletEngineBenchmarkRunSchema).max(40),
    summary: z
      .object({
        medianTimeToFirstTokenMs: finite.nonnegative(),
        /** Median of the pure-prefill prompt rates; null when no run observed pure prefill. */
        medianPromptTokensPerSecond: finite.nonnegative().nullish(),
        medianGenerationTokensPerSecond: finite.nonnegative().nullish(),
        medianFollowUpTimeToFirstTokenMs: finite.nonnegative().nullish(),
        medianFollowUpCachedTokens: finite.nonnegative().nullish(),
        /** Largest engine footprint and Metal allocation after any run. */
        peakProcessFootprintBytes: count.nullish(),
        peakMetalAllocatedBytes: count.nullish(),
        medianPrepareMs: finite.nonnegative().nullish(),
        medianPrefillMs: finite.nonnegative().nullish(),
        medianRawFirstTokenMs: finite.nonnegative().nullish(),
        medianDecodeMs: finite.nonnegative().nullish(),
        medianDecodeTokensPerSecond: finite.nonnegative().nullish(),
        medianProducerJoinMs: finite.nonnegative().nullish(),
      })
      .passthrough(),
    draftAcceptance: z.number().min(0).max(1).nullish(),
    receiptPath: z.string().max(4096).nullish(),
    planCalibration: z.object({ point: modelPlanCalibrationPointSchema }).passthrough().nullish(),
    /** What each stage clock measures; never read an end-to-end interval as a stage (row 1541). */
    stageBoundaries: z.record(z.string().max(64), z.string().max(1024)).nullish(),
    /** Where the counted tokens and clocks end (terminal EOS/stop handling; row 1541). */
    terminalBoundary: z.string().max(2048).nullish(),
    /** The pinned workload's generator, nonce scheme and prompt hash rule. */
    workload: z.record(z.string().max(64), z.string().max(512)).nullish(),
    warmupRequests: count.nullish(),
    pairCells: z
      .array(
        z
          .object({ label: z.string().max(64), runIndices: z.array(count).max(40), note: z.string().max(1024).nullish() })
          .passthrough(),
      )
      .max(8)
      .nullish(),
    scenarioRuns: z
      .array(
        z
          .object({
            scenario: z.enum(["cancellation", "producer_error"]),
            outcome: z.string().max(64),
            injectedFault: z.boolean().nullish(),
            promptTokens: count.nullish(),
            cachedTokens: count.nullish(),
            rawTokensObserved: count,
            stages: z.unknown().nullish(),
            durationMs: finite.nonnegative(),
            promptSHA256: z.string().max(64).nullish(),
            note: z.string().max(1024).nullish(),
          })
          .passthrough(),
      )
      .max(8)
      .nullish(),
  })
  .passthrough();
export type OrvletEngineBenchmarkReceipt = z.infer<typeof orvletEngineBenchmarkReceiptSchema>;
