import { z } from "zod";

/**
 * Model surgery surface (rows 2786, 2789, 2793; specs/model-surgery-surface.md). One Train op reaches the three local
 * engines: weight-space merge, layer stacking and ranked layer pruning. The Python engines are the authority; these
 * schemas bound what crosses the wire.
 */
export const MODEL_MERGE_METHODS = ["linear", "slerp", "task_arithmetic", "ties", "dare", "model_stock"] as const;
export type ModelMergeMethod = (typeof MODEL_MERGE_METHODS)[number];
/** Methods that form task vectors against a base checkpoint. */
export const MODEL_MERGE_DELTA_METHODS: readonly ModelMergeMethod[] = ["task_arithmetic", "ties", "dare", "model_stock"];
/** Methods that define no per-model weights (the engine refuses `--weight` for them). */
export const MODEL_MERGE_UNWEIGHTED_METHODS: readonly ModelMergeMethod[] = ["ties", "slerp", "model_stock"];
/** Row 2788: methods the evolutionary merge search may choose between (TIES uses the first checkpoint as its base). */
export const MERGE_SEARCH_METHODS = ["linear", "slerp", "ties"] as const;
export type MergeSearchMethod = (typeof MERGE_SEARCH_METHODS)[number];
export const MERGE_SEARCH_MAX_CANDIDATES = 150;
export const MODEL_PRUNE_MODES = ["rank", "contiguous", "greedy"] as const;
/** Rope scaling methods of the context-extension engine (row 2792). */
export const UPCYCLE_ROUTER_INITS = ["normal", "zeros", "dense"] as const;
export type UpcycleRouterInit = (typeof UPCYCLE_ROUTER_INITS)[number];

export const QUANTIZE_METHODS = ["gptq", "awq"] as const;
export type QuantizeMethod = (typeof QUANTIZE_METHODS)[number];

export const CONTEXT_EXTEND_METHODS = ["linear", "ntk", "yarn"] as const;
export type ContextExtendMethod = (typeof CONTEXT_EXTEND_METHODS)[number];

const modelId = z.string().min(1).max(2048);
const layerBound = z.number().int().min(0).max(4096);

export const modelSurgerySpecSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("merge"),
      models: z.array(modelId).min(2).max(4),
      base: modelId.optional(),
      method: z.enum(MODEL_MERGE_METHODS),
      weights: z.array(z.number().finite().min(-10).max(10)).min(2).max(4).optional(),
      params: z.record(z.string().regex(/^[a-z_]{1,24}$/u), z.number().finite()).optional(),
    })
    .strict(),
  // Row 2788: build-only; the search scores every candidate on the user's held-out JSONL within the stated budgets.
  z
    .object({
      kind: z.literal("search"),
      models: z.array(modelId).min(2).max(4),
      methods: z.array(z.enum(MERGE_SEARCH_METHODS)).min(1).max(3),
      datasetPath: z.string().min(1).max(4096).startsWith("/"),
      seed: z.number().int().min(0).max(2_147_483_647).default(0),
      maxCandidates: z.number().int().min(2).max(MERGE_SEARCH_MAX_CANDIDATES),
      maxSeconds: z.number().finite().min(5).max(86_400),
      maxMemoryMb: z.number().finite().min(256).max(1_048_576).optional(),
      maxLength: z.number().int().min(16).max(8192).default(256),
    })
    .strict(),
  z
    .object({
      kind: z.literal("stack"),
      model: modelId,
      ranges: z.array(z.tuple([layerBound, layerBound])).min(1).max(64),
    })
    .strict(),
  z
    .object({
      kind: z.literal("prune"),
      model: modelId,
      datasetPath: z.string().min(1).max(4096).startsWith("/"),
      targetLayers: z.number().int().min(1).max(4096),
      mode: z.enum(MODEL_PRUNE_MODES).default("contiguous"),
      keepFirst: z.number().int().min(0).max(4096).default(0),
      keepLast: z.number().int().min(0).max(4096).default(0),
      maxLength: z.number().int().min(16).max(8192).default(256),
      healIters: z.number().int().min(0).max(2000).default(0),
    })
    .strict(),
  // Rows 2792 and 2791: build-only kinds; the engines' own measured gates accept or refuse the result.
  z
    .object({
      kind: z.literal("context"),
      model: modelId,
      method: z.enum(CONTEXT_EXTEND_METHODS),
      factor: z.number().finite().gt(1).max(64),
      length: z.number().int().min(256).max(1_048_576),
      textPath: z.string().min(1).max(4096).startsWith("/"),
      minNeedleAccuracy: z.number().finite().gt(0).max(1),
      maxPerplexityRatio: z.number().finite().gt(0).max(1000).optional(),
      maxPerplexity: z.number().finite().gt(0).max(1e6).optional(),
    })
    .strict(),
  // Row 2790: dense-to-MoE upcycling; the routers are trained on the user's rows and the held-out loss is compared with the dense parent.
  z
    .object({
      kind: z.literal("upcycle"),
      model: modelId,
      experts: z.number().int().min(2).max(64),
      topK: z.number().int().min(1).max(64),
      routerInit: z.enum(UPCYCLE_ROUTER_INITS),
      /** JSONL rows of `text`: the first 80% train the routers, the last 20% (at least 4) are the held-out rows. */
      dataPath: z.string().min(1).max(4096).startsWith("/"),
      steps: z.number().int().min(1).max(5000).default(200),
      maxLength: z.number().int().min(16).max(2048).default(128),
    })
    .strict(),
  // Row 2804: GPTQ (v1) or AWQ (GEMM) export; the build measures the written file and the gate accepts or refuses it.
  z
    .object({
      kind: z.literal("quantize"),
      model: modelId,
      method: z.enum(QUANTIZE_METHODS),
      bits: z.union([z.literal(4), z.literal(8)]),
      groupSize: z.union([z.literal(32), z.literal(64), z.literal(128)]),
      /** JSONL rows of `text`: the first `calibrationRows` calibrate, the rest are the held-out rows the gate measures. */
      calibrationPath: z.string().min(1).max(4096).startsWith("/"),
      calibrationRows: z.number().int().min(4).max(512).default(32),
      maxLength: z.number().int().min(16).max(2048).default(128),
    })
    .strict(),
  z.discriminatedUnion("operation", [
    z.object({ kind: z.literal("vocab"), operation: z.literal("extend"), model: modelId, tokens: z.array(z.string().min(1).max(64)).min(1).max(2048) }).strict(),
    z.object({ kind: z.literal("vocab"), operation: z.literal("transplant"), model: modelId, donor: modelId }).strict(),
  ]),
]);
export type ModelSurgerySpec = z.infer<typeof modelSurgerySpecSchema>;

export const modelSurgeryRequestSchema = z
  .object({
    op: z.literal("modelSurgery"),
    /** `preview` writes nothing; `build` starts a job and needs a `name`. */
    mode: z.enum(["preview", "build"]),
    name: z.string().trim().min(1).max(80).optional(),
    surgery: modelSurgerySpecSchema,
  })
  .strict();
export type ModelSurgeryRequest = z.infer<typeof modelSurgeryRequestSchema>;

const count = z.number().int().min(0);
const text = z.string().max(600);

/** What a preview or finished build shows: human-readable lines plus the numbers the cards chart. */
export const modelSurgeryResultSchema = z
  .object({
    kind: z.enum(["merge", "search", "stack", "prune", "context", "vocab", "quantize", "upcycle"]),
    lines: z.array(text).max(80),
    merge: z.strictObject({ tensorCount: count, parameterCount: count, modelCount: count }).optional(),
    /** Row 2788: the search outcome; every candidate tried (loss, lower is better; null when the loss was not finite). */
    search: z
      .strictObject({
        baselineScore: z.number().finite().nullable(),
        bestScore: z.number().finite(),
        bestIndex: count,
        stopReason: z.string().max(40),
        outputSha256: z.string().length(64),
        replayCommand: z.string().max(4200),
        candidates: z
          .array(z.strictObject({ index: count, method: z.enum(MERGE_SEARCH_METHODS), weights: z.array(z.number().finite()).max(4), score: z.number().finite().nullable() }))
          .max(MERGE_SEARCH_MAX_CANDIDATES),
      })
      .optional(),
    stack: z
      .strictObject({
        layersBefore: count,
        layersAfter: count,
        parametersBefore: count,
        parametersAfter: count,
        weightBytesBefore: count,
        weightBytesAfter: count,
        kvCacheBytesPerTokenBefore: count.nullable(),
        kvCacheBytesPerTokenAfter: count.nullable(),
      })
      .optional(),
    prune: z
      .strictObject({
        layersBefore: count,
        layersAfter: count,
        ranking: z.array(z.strictObject({ layer: count, lossDelta: z.number().finite() })).max(4096),
        removedLayers: z.array(count).max(4096),
        predictedLossChange: z.number().finite(),
        measuredRankingLossChange: z.number().finite(),
        measuredHeldOutLossChange: z.number().finite(),
      })
      .optional(),
    /** Row 2792: the context-extension card's verdict. */
    context: z
      .strictObject({
        accepted: z.boolean(),
        reasons: z.array(text).max(20),
        cardPath: z.string().max(4096),
        needleAccuracy: z.number().finite(),
        baselineNeedleAccuracy: z.number().finite(),
        perplexity: z.number().finite(),
        baselinePerplexity: z.number().finite(),
        perplexityRatio: z.number().finite().nullable(),
      })
      .optional(),
    /** Row 2790: the held-out comparison of the dense parent, the untrained upcycle and the router-trained MoE. */
    upcycle: z
      .strictObject({
        experts: count,
        topK: count,
        routerInit: z.enum(UPCYCLE_ROUTER_INITS),
        routerLayers: count,
        trainRows: count,
        heldOutRows: count,
        steps: count,
        denseLoss: z.number().finite(),
        upcycledLoss: z.number().finite(),
        trainedLoss: z.number().finite(),
        trainLossFirst: z.number().finite(),
        trainLossLast: z.number().finite(),
      })
      .optional(),
    /** Row 2804: the measured gate of a quantized export (a refused export is deleted; the numbers are kept). */
    quantize: z
      .strictObject({
        accepted: z.boolean(),
        reasons: z.array(text).max(10),
        method: z.enum(QUANTIZE_METHODS),
        bits: z.number().int(),
        groupSize: z.number().int(),
        layerCount: count,
        heldOutRows: count,
        sourceLoss: z.number().finite(),
        exportLoss: z.number().finite(),
        lossRatio: z.number().finite(),
        meanKL: z.number().finite(),
        rtnMeanKL: z.number().finite(),
        allowedKL: z.number().finite(),
      })
      .optional(),
    /** Row 2791: the round-trip gate the vocabulary edit passed (a failing edit is refused and writes nothing). */
    vocab: z.strictObject({ oldRows: count, newRows: count, roundTripTexts: count, roundTripFailures: count }).optional(),
  })
  .strict();
export type ModelSurgeryResult = z.infer<typeof modelSurgeryResultSchema>;

/** Folds the engine's JSON driver output rules for the supervisor: one `surgery-result` line, or an `error` line. */
export function parseSurgeryDriverLines(lines: readonly string[]): { result?: ModelSurgeryResult; error?: string } {
  let error: string | undefined;
  let result: ModelSurgeryResult | undefined;
  for (const line of lines) {
    let value: { event?: unknown; message?: unknown; result?: unknown };
    try {
      value = JSON.parse(line) as typeof value;
    } catch {
      continue;
    }
    if (value.event === "error" && typeof value.message === "string") error = value.message;
    if (value.event === "surgery-result") {
      const parsed = modelSurgeryResultSchema.safeParse(value.result);
      if (parsed.success) result = parsed.data;
      else error = "The surgery worker returned a result Orvlet could not read.";
    }
  }
  return { ...(result ? { result } : {}), ...(error ? { error } : {}) };
}

export const modelSurgeryRequestSchemas = [modelSurgeryRequestSchema] as const;

declare module "./protocol.js" {
  interface TrainingResult {
    /** Rows 2786, 2789, 2793: a model-surgery preview. */
    readonly surgery?: ModelSurgeryResult;
  }
}
