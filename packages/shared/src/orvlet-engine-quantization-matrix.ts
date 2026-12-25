import { z } from "zod";

/**
 * The Orvlet Engine's measured quantization comparison (specs/quantization-matrix-v153-row-1097.md):
 * one Q4_K_M, one Q8_0 and one BF16 local artifact, each measured by the engine. Numbers, settings
 * and artifact identities only; never prompt or answer text.
 */
export const ORVLET_ENGINE_QUANTIZATION_LEVELS = ["Q4_K_M", "Q8_0", "BF16"] as const;
export const orvletEngineQuantizationLevelSchema = z.enum(ORVLET_ENGINE_QUANTIZATION_LEVELS);
export type OrvletEngineQuantizationLevel = z.infer<typeof orvletEngineQuantizationLevelSchema>;

const modelId = z.string().min(1).max(2048);
const finite = z.number().finite();
const count = z.number().int().nonnegative();

/** The three catalog ids, in Q4_K_M, Q8_0, BF16 order, plus optional benchmark settings. */
export const orvletEngineQuantizationMatrixRequestSchema = z
  .object({
    modelIds: z
      .tuple([modelId, modelId, modelId])
      .refine((ids) => new Set(ids).size === ids.length, "Choose three different models."),
    promptTokens: z.number().int().min(16).max(32_768).optional(),
    maxTokens: z.number().int().min(1).max(4096).optional(),
    runs: z.number().int().min(1).max(20).optional(),
  })
  .strict();
export type OrvletEngineQuantizationMatrixRequest = z.infer<typeof orvletEngineQuantizationMatrixRequestSchema>;

export const orvletEngineQuantizationMatrixRowSchema = z
  .object({
    modelId,
    quantization: orvletEngineQuantizationLevelSchema,
    format: z.string().max(32),
    weightsBytes: z.number().int().positive(),
    artifactSHA256: z.string().regex(/^[0-9a-f]{64}$/).nullish(),
    loadedWeightsBytes: count,
    contextTokens: count,
    runtimeMemoryBytes: z.number().int().positive(),
    runtimeMemorySource: z.enum(["metal-allocated", "process-footprint"]),
    /** The same source after the previous model unloaded and before this one loaded. */
    runtimeMemoryBaselineBytes: count.nullish(),
    perplexity: finite.positive(),
    meanNegativeLogLikelihood: finite.nonnegative(),
    scoredTokens: z.number().int().positive(),
    corpusRevision: z.string().min(1).max(64),
    medianGenerationTokensPerSecond: finite.positive().nullish(),
    /** Null when no run observed the pure prompt-processing stage (row 1541). */
    medianPromptTokensPerSecond: finite.nonnegative().nullish(),
    medianTimeToFirstTokenMs: finite.nonnegative(),
    generationTokensPerSecond: z.array(finite.nonnegative().nullable()).max(20),
    measuredAt: z.string().max(64),
  })
  .passthrough();
export type OrvletEngineQuantizationMatrixRow = z.infer<typeof orvletEngineQuantizationMatrixRowSchema>;

export const orvletEngineQuantizationMatrixReceiptSchema = z
  .object({
    object: z.literal("orvlet.quantization-matrix"),
    version: z.string().max(64),
    runtimeRevision: z.string().max(256),
    createdAt: z.string().max(64),
    machine: z
      .object({ chip: z.string().max(256), memoryBytes: count, osVersion: z.string().max(256) })
      .passthrough(),
    corpusRevision: z.string().min(1).max(64),
    scoredTokens: z.number().int().positive(),
    settings: z
      .object({ promptTokens: count, maxTokens: count, runs: count, temperature: finite, followUp: z.boolean() })
      .passthrough(),
    rows: z.array(orvletEngineQuantizationMatrixRowSchema).length(3),
    receiptPath: z.string().max(4096).nullish(),
  })
  .passthrough()
  .superRefine((receipt, context) => {
    const levels = receipt.rows.map((row) => row.quantization);
    if (ORVLET_ENGINE_QUANTIZATION_LEVELS.some((level, index) => levels[index] !== level)) {
      context.addIssue({ code: "custom", message: "The comparison must list Q4_K_M, Q8_0 and BF16 in order." });
    }
    if (new Set(receipt.rows.map((row) => row.modelId)).size !== receipt.rows.length) {
      context.addIssue({ code: "custom", message: "The comparison measured the same model twice." });
    }
    if (receipt.rows.some((row) => row.corpusRevision !== receipt.corpusRevision || row.scoredTokens !== receipt.scoredTokens)) {
      context.addIssue({ code: "custom", message: "Every row must score the same sample." });
    }
  });
export type OrvletEngineQuantizationMatrixReceipt = z.infer<typeof orvletEngineQuantizationMatrixReceiptSchema>;
