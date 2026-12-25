/**
 * Structured pruning with recovery and quality gates (specs/structured-pruning-row1561.md): the
 * request, the declared structural policy and the worker's result as runtime-validated schemas.
 * Pure: no filesystem, no process, no UI.
 */
import { z } from "zod";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const positiveInt = z.number().int().positive();

export const STRUCTURED_PRUNING_MODEL_TYPES = ["llama", "qwen2", "qwen3", "mistral", "qwen3_moe", "olmoe"] as const;
/** Mixture-of-experts types the routed-expert (REAP) policy accepts (row 1709). */
export const EXPERT_PRUNING_MODEL_TYPES = ["qwen3_moe", "olmoe"] as const;
const facetName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u);

export const structuredPruningPolicySchema = z
  .strictObject({
    /** Keep this fraction of every layer's MLP intermediate neurons (rounded up to `multipleOf`). */
    mlp: z.strictObject({ keepFraction: z.number().gt(0).lt(1), multipleOf: z.number().int().min(1).max(256).optional() }).optional(),
    /** Remove whole grouped-query KV groups with their query heads in every layer. */
    attention: z.strictObject({ removeKvGroups: positiveInt.max(64) }).optional(),
    /** Remove whole decoder layers by index. */
    layers: z.strictObject({ remove: z.array(z.number().int().nonnegative().max(1023)).min(1).max(256) }).optional(),
    /**
     * Routed-expert (REAP) pruning (row 1709): drop this fraction of every MoE layer's routed experts,
     * ranked by router-weighted expert output norm on the calibration rows; protected facets (rows'
     * `facet`) keep their own top experts. Not combined with mlp, attention or layers.
     */
    experts: z
      .strictObject({
        removeFraction: z.number().gt(0).lt(0.5),
        protectedFacets: z.array(facetName).max(32).optional(),
        minKeepPerProtectedFacet: z.number().int().min(0).max(256).optional(),
      })
      .optional(),
    importance: z.enum(["magnitude", "activation"]).default("magnitude"),
    /** The final reloaded artifact's held-out loss divided by the original's must not exceed this. */
    qualityFloor: z.strictObject({ maxLossRatio: z.number().min(1).max(100) }),
    recovery: z
      .discriminatedUnion("mode", [
        z.strictObject({ mode: z.literal("none") }),
        /**
         * External or separately trained recovery: the caller exports the staged shape, trains it
         * elsewhere (or with Train -> Fuse) and supplies the recovered folder as `recoveredModel`.
         * Orvlet verifies exact structural identity and measures it against the same floor.
         */
        z.strictObject({ mode: z.literal("adopt") }),
        z.strictObject({
          mode: z.literal("distill"),
          steps: positiveInt.max(5000),
          batchSize: positiveInt.max(16),
          maxSequenceLength: z.number().int().min(8).max(2048),
          learningRate: z.number().gt(0).lte(0.01),
        }),
      ])
      .default({ mode: "none" }),
  })
  .superRefine((policy, context) => {
    if (!policy.mlp && !policy.attention && !policy.layers && !policy.experts) {
      context.addIssue({ code: "custom", message: "The policy must remove at least one structural unit." });
    }
    if (policy.experts && (policy.mlp || policy.attention || policy.layers)) {
      context.addIssue({ code: "custom", path: ["experts"], message: "Expert pruning cannot be combined with mlp, attention or layers." });
    }
    if (policy.experts && policy.recovery.mode !== "none") {
      context.addIssue({ code: "custom", path: ["recovery"], message: "Expert pruning measures the pruned model as written; recovery must be none." });
    }
    if (policy.experts?.protectedFacets && new Set(policy.experts.protectedFacets).size !== policy.experts.protectedFacets.length) {
      context.addIssue({ code: "custom", path: ["experts", "protectedFacets"], message: "A protected facet appears twice." });
    }
    if (policy.layers && new Set(policy.layers.remove).size !== policy.layers.remove.length) {
      context.addIssue({ code: "custom", path: ["layers", "remove"], message: "A layer index appears twice." });
    }
  });
export type StructuredPruningPolicy = z.infer<typeof structuredPruningPolicySchema>;

export const structuredPruningRequestSchema = z.strictObject({
  op: z.literal("pruneModel"),
  /** Row 2816: licence findings the user acknowledged. */
  acknowledgeLicenses: z.array(z.string().min(1).max(2400)).max(16).optional(),
  model: z.string().min(1).max(2048),
  name: z
    .string()
    .min(1)
    .max(80)
    .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/u, "Use letters, digits, spaces, '.', '_' and '-'."),
  /** JSONL rows (`text`, `messages` or `prompt`/`completion`) the quality floor is measured on. */
  heldOutPath: z.string().min(1).max(4096).startsWith("/"),
  /** Optional separate JSONL for activation importance and distillation; must not overlap held-out. */
  calibrationPath: z.string().min(1).max(4096).startsWith("/").optional(),
  /** Library model id of the externally recovered folder; required exactly when recovery.mode is adopt. */
  recoveredModel: z.string().min(1).max(2048).optional(),
  policy: structuredPruningPolicySchema,
});

/** Adopt recovery names its recovered folder; every other recovery mode must not. */
export function structuredPruningRecoveryProblem(request: { policy: { recovery: { mode: string } }; recoveredModel?: string | undefined }): string | undefined {
  return (request.policy.recovery.mode === "adopt") === (request.recoveredModel !== undefined)
    ? undefined
    : "recoveredModel is required for adopt recovery and invalid otherwise.";
}
export type StructuredPruningRequest = z.infer<typeof structuredPruningRequestSchema>;

const latencySchema = z.strictObject({
  promptTokens: positiveInt,
  newTokens: positiveInt,
  repetitions: positiveInt,
  prefillTokensPerSecond: z.number().finite().positive(),
  decodeTokensPerSecond: z.number().finite().positive(),
  prefillSamples: z.array(z.number().finite()).max(32),
  decodeSamples: z.array(z.number().finite()).max(32),
});

const measurementSchema = z.strictObject({
  loss: z.number().finite().positive(),
  perplexity: z.number().finite().positive(),
  top1Accuracy: z.number().finite().min(0).max(1),
  tokens: positiveInt,
  parameters: positiveInt,
  weightMemoryBytes: positiveInt,
  peakMemoryBytes: positiveInt,
  latency: latencySchema,
  greedyTokenIds: z.array(z.number().int().nonnegative()).max(64),
});
export type StructuredPruningMeasurement = z.infer<typeof measurementSchema>;

const dimensionSchema = z.strictObject({ before: positiveInt, after: positiveInt });

export const structuredPruningAcceptedResultSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("orvlet.pruning-result"),
  decision: z.enum(["accepted", "rejected-quality-floor"]),
  source: z.strictObject({
    treeSHA256: sha256,
    files: positiveInt,
    license: z.string().min(1).max(200),
    modelType: z.enum(STRUCTURED_PRUNING_MODEL_TYPES),
    parameters: positiveInt,
  }),
  output: z.strictObject({ treeSHA256: sha256, files: positiveInt, directory: z.string().min(1).max(4096), license: z.string().min(1).max(200) }),
  structure: z.strictObject({
    layers: z.strictObject({ before: positiveInt, after: positiveInt, kept: z.array(z.number().int().nonnegative()).min(1).max(1024) }),
    attentionHeads: dimensionSchema,
    kvHeads: dimensionSchema,
    intermediate: dimensionSchema,
    headDim: positiveInt,
    /** Routed-expert pruning only: experts per MoE layer before and after, and the saliency file's hash. */
    experts: z
      .strictObject({
        before: positiveInt,
        after: positiveInt,
        moeLayers: positiveInt,
        protectedExperts: z.number().int().nonnegative(),
        saliencySHA256: sha256,
      })
      .optional(),
  }),
  policy: structuredPruningPolicySchema,
  recovery: z.discriminatedUnion("mode", [
    z.strictObject({ mode: z.literal("none") }),
    z.strictObject({ mode: z.literal("adopt"), recoveredTreeSHA256: sha256 }),
    z.strictObject({
      mode: z.literal("distill"),
      steps: positiveInt,
      firstKl: z.number().finite(),
      lastKl: z.number().finite(),
      learningRate: z.number().positive(),
      batchSize: positiveInt,
      maxSequenceLength: positiveInt,
      teacher: z.literal("original"),
    }),
  ]),
  heldOut: z.strictObject({ sha256, rows: positiveInt, tokens: positiveInt }),
  calibration: z.strictObject({ sha256, rows: z.number().int().nonnegative() }).nullable(),
  original: measurementSchema,
  prunedBeforeRecovery: measurementSchema.nullable(),
  pruned: measurementSchema,
  comparison: z.strictObject({
    lossRatio: z.number().finite().positive(),
    qualityFloorMaxLossRatio: z.number().finite(),
    parameterRatio: z.number().finite().positive(),
    weightMemoryRatio: z.number().finite().positive(),
    decodeSpeedup: z.number().finite().positive(),
    prefillSpeedup: z.number().finite().positive(),
    /** Original and pruned generations alternated in one worker process; the speedup to quote. */
    pairedLatency: z.strictObject({
      rounds: positiveInt,
      originalPrefillTokensPerSecond: z.number().finite().positive(),
      prunedPrefillTokensPerSecond: z.number().finite().positive(),
      originalDecodeTokensPerSecond: z.number().finite().positive(),
      prunedDecodeTokensPerSecond: z.number().finite().positive(),
      samples: z.strictObject({
        original: z.strictObject({ prefill: z.array(z.number().finite()).max(64), decode: z.array(z.number().finite()).max(64) }),
        pruned: z.strictObject({ prefill: z.array(z.number().finite()).max(64), decode: z.array(z.number().finite()).max(64) }),
      }),
      decodeSpeedup: z.number().finite().positive(),
      prefillSpeedup: z.number().finite().positive(),
    }),
  }),
  reloaded: z.literal(true),
  mlxVersion: z.string().max(64).nullable(),
});
export type StructuredPruningWorkerResult = z.infer<typeof structuredPruningAcceptedResultSchema>;

export const structuredPruningRefusalSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal("orvlet.pruning-result"),
  decision: z.literal("rejected"),
  code: z.string().min(1).max(80),
  message: z.string().min(1).max(2000),
});
export type StructuredPruningRefusal = z.infer<typeof structuredPruningRefusalSchema>;

export const structuredPruningResultSchema = z.union([structuredPruningAcceptedResultSchema, structuredPruningRefusalSchema]);

/** The Main-verified record stored beside a promoted pruned model and in the job folder. */
export const structuredPruningReportSchema = z.strictObject({
  format: z.literal("orvlet.structured-pruning"),
  version: z.literal(1),
  createdAt: z.string().max(40),
  sourceModelId: z.string().min(1).max(2048),
  outputName: z.string().min(1).max(80),
  /** Main re-hashed the source before and after the worker ran and found it unchanged. */
  sourceUnchanged: z.literal(true),
  /** Main re-hashed the staged output and it equals the hash the worker measured. */
  outputHashVerified: z.literal(true),
  decision: z.enum(["accepted", "rejected-quality-floor"]),
  promoted: z.boolean(),
  result: structuredPruningAcceptedResultSchema,
});
export type StructuredPruningReport = z.infer<typeof structuredPruningReportSchema>;

/**
 * The decision Main re-derives from the measured numbers rather than trusting the worker's label:
 * accepted only when the reloaded artifact is no worse than the declared floor.
 */
export function structuredPruningDecision(result: StructuredPruningWorkerResult): "accepted" | "rejected-quality-floor" {
  const ratio = result.pruned.loss / result.original.loss;
  return ratio <= result.policy.qualityFloor.maxLossRatio ? "accepted" : "rejected-quality-floor";
}
