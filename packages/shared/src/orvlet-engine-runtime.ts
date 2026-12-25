/* eslint-disable max-lines -- Engine presets, load options and benchmark receipts share one contract module. */
/**
 * Orvlet Engine presets, load options and benchmark receipts (specs/orvlet-engine-runtime-parity.md).
 *
 * Presets are a setting (`orvletEnginePresets`) that Main passes to the engine as an option; the
 * engine resolves them. Benchmark receipts are written by the engine; these schemas validate what
 * crosses into Main, the Host and the renderer.
 */
import { z } from "zod";
import { orvletEnginePagedKVCacheProblem, orvletEngineWeightBitsSchema, weightBitsIssues } from "./orvlet-engine-load-checks.js";

import { orvletEngineAdditionalLoadFields, orvletEnginePrecisionAndBatchFields, orvletEnginePrecisionAndBatchIssues } from "./orvlet-engine-load-fields.js";
export * from "./orvlet-engine-load-fields.js";

export const ORVLET_ENGINE_MAX_PRESETS = 64;
/** Letters, digits, `.`, `_`, `-`, `:` and `/`, 1–64 characters. */
export const ORVLET_ENGINE_PRESET_ALIAS_PATTERN = /^[A-Za-z0-9._:/-]{1,64}$/u;
export const ORVLET_ENGINE_DRAFT_TOKENS = { min: 1, max: 8, default: 3 } as const;
/** A trained adapter's folder name in Orvlet's adapters folder (specs/train-and-export.md). */
export const orvletEngineAdapterIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);

/** At most this many adapters in a stack (specs/train-and-export.md, "Stacked adapters"). */
export const ORVLET_ENGINE_MAX_STACKED_ADAPTERS = 4;

/** One adapter of a stack and its weight (-4 to 4, default 1). */
export const orvletEngineStackedAdapterSchema = z
  .object({
    id: orvletEngineAdapterIdSchema,
    weight: z.number().finite().min(-4).max(4).optional(),
  })
  .strict();
export type OrvletEngineStackedAdapter = z.infer<typeof orvletEngineStackedAdapterSchema>;

/** A stack: 1–4 distinct adapters. */
export const orvletEngineAdapterStackSchema = z
  .array(orvletEngineStackedAdapterSchema)
  .min(1)
  .max(ORVLET_ENGINE_MAX_STACKED_ADAPTERS)
  .refine((stack) => new Set(stack.map((item) => item.id)).size === stack.length, {
    message: "an adapter is listed twice",
  });

export const orvletEngineKvBitsSchema = z.union([z.literal(16), z.literal(8), z.literal(4)]);
export type OrvletEngineKvBits = z.infer<typeof orvletEngineKvBitsSchema>;

/** Explicit TurboQuant preset; supported by MLX models through the pinned mlx-swift-lm API. */
export const orvletEngineKvCacheModeSchema = z.literal("turbo-quant-balanced");
export type OrvletEngineKvCacheMode = z.infer<typeof orvletEngineKvCacheModeSchema>;

/** Prompt tokens per prefill forward: 32–2048 in steps of 32 (specs/orvlet-engine-runtime-parity.md, "Prefill chunk"). */
export const orvletEnginePrefillChunkSchema = z.number().int().min(32).max(2048).multipleOf(32);

import { orvletEnginePerformanceFields, orvletEngineDraftCutoffProblem } from "./orvlet-engine-performance.js";
export * from "./orvlet-engine-performance.js";
import { orvletEngineFlashAttentionSchema } from "./orvlet-engine-attention-kernel.js";
export * from "./orvlet-engine-attention-kernel.js";
import { orvletEngineLayerRangesSchema, orvletEngineTopologyTuningBindingSchema, sameLayerRanges } from "./orvlet-engine-layer-map.js";
export * from "./orvlet-engine-layer-map.js";

/** Requests a batched GGUF model serves at once (specs/orvlet-engine-serving.md); 1 is one at a time. */
export const ORVLET_ENGINE_PARALLEL = { min: 1, max: 8 } as const;

/**
 * GGUF draft-model-free self-speculation strategies
 * (specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md). Lookup-cache mode is not offered.
 */
export const ORVLET_ENGINE_SELF_SPECULATION = ["ngram-simple", "ngram-map-k", "ngram-mod"] as const;
export const orvletEngineSelfSpeculationSchema = z.enum(ORVLET_ENGINE_SELF_SPECULATION);
export type OrvletEngineSelfSpeculation = z.infer<typeof orvletEngineSelfSpeculationSchema>;

/**
 * The Mac and model files a tuned MTP depth was measured on (row 505,
 * specs/orvlet-engine-mtp-depth-autotuning-v153-row-1115.md). The Engine ignores the tuned depth on
 * another Mac or after the model's files changed.
 */
export const orvletEngineMtpTuningBindingSchema = z
  .object({
    device: z.string().min(1).max(512),
    modelIdentity: z.string().regex(/^[0-9a-f]{64}$/u),
    depth: z.number().int().min(1).max(3).nullable(),
    measuredAt: z.string().min(1).max(64),
  })
  .strict();
export type OrvletEngineMtpTuningBinding = z.infer<typeof orvletEngineMtpTuningBindingSchema>;

/** A named or per-model set of defaults; without `alias` it holds the model's own defaults. */
export const orvletEnginePresetSchema = z
  .object({
    model: z.string().min(1).max(2048),
    alias: z.string().regex(ORVLET_ENGINE_PRESET_ALIAS_PATTERN).optional(),
    temperature: z.number().min(0).max(2).optional(),
    topP: z.number().min(0).max(1).optional(),
    topK: z.number().int().min(0).max(100_000).optional(),
    minP: z.number().min(0).max(1).optional(),
    repetitionPenalty: z.number().min(0).max(10).optional(),
    presencePenalty: z.number().min(-2).max(2).optional(),
    frequencyPenalty: z.number().min(-2).max(2).optional(),
    excludeThinkingBlocks: z.boolean().optional(),
    /** Ollama Modelfile defaults (`specs/ollama-modelfile-presets.md`). */
    systemPrompt: z
      .string()
      .refine(
        (value) => new TextEncoder().encode(value).byteLength <= 48 * 1024 && !value.includes("\0"),
        { message: "The system prompt must be at most 48 KiB and must not contain NUL." },
      )
      .optional(),
    stopSequences: z
      .array(
        z
          .string()
          .min(1)
          .refine(
            (value) => new TextEncoder().encode(value).byteLength <= 1024 && !value.includes("\0"),
            { message: "Each stop sequence must be at most 1 KiB and must not contain NUL." },
          ),
      )
      .min(1)
      .max(16)
      .optional(),
    /** DRY sampling (specs/orvlet-engine-runtime-parity.md, "DRY sampling"); off without a positive multiplier. */
    dryMultiplier: z.number().min(0).max(100).optional(),
    dryBase: z.number().min(1).max(10).optional(),
    dryAllowedLength: z.number().int().min(1).max(1000).optional(),
    dryPenaltyLastN: z.number().int().min(-1).max(1_048_576).optional(),
    logitBias: z
      .record(
        z
          .string()
          .regex(/^(0|[1-9][0-9]*)$/u)
          .refine((id) => Number(id) <= 2_147_483_647),
        z.number().finite().min(-100).max(100),
      )
      .refine((map) => Object.keys(map).length <= 1024, {
        message: "At most 1,024 token biases are allowed.",
      })
      .optional(),
    bannedStrings: z
      .array(
        z
          .string()
          .min(1)
          .refine((text) => new TextEncoder().encode(text).length <= 256 && !text.includes("\0"), {
            message: "Each banned string must be 1–256 UTF-8 bytes without NUL.",
          }),
      )
      .max(32)
      .optional(),
    maxTokens: z.number().int().min(1).max(1_048_576).optional(),
    seed: z.number().int().min(0).max(4_294_967_295).optional(),
    contextTokens: z.number().int().min(512).max(1_048_576).optional(),
    kvBits: orvletEngineKvBitsSchema.optional(),
    weightBits: orvletEngineWeightBitsSchema.optional(),
    kvCacheMode: orvletEngineKvCacheModeSchema.optional(),
    draftModel: z.string().min(1).max(2048).optional(),
    draftTokens: z
      .number()
      .int()
      .min(ORVLET_ENGINE_DRAFT_TOKENS.min)
      .max(ORVLET_ENGINE_DRAFT_TOKENS.max)
      .optional(),
    /** Same-target MTP proposals per verification round. */
    mtpDepth: z.number().int().min(1).max(3).optional(),
    /**
     * An installed Gemma 4 assistant checkpoint (catalog id) drafting for a Gemma 4 vision-language
     * target at `mtpDepth` (specs/orvlet-engine-gemma4-mtp-v153-row-1274.md).
     */
    mtpAssistant: z.string().min(1).max(2048).optional(),
    /** Where a tuned `mtpDepth` was measured; written together with it by Apply (row 505). */
    mtpTuning: orvletEngineMtpTuningBindingSchema.optional(),
    /** GGUF draft-model-free self-speculation strategy (row 1224). */
    selfSpeculation: orvletEngineSelfSpeculationSchema.optional(),
    /** A trained adapter applied when this preset loads its model (specs/train-and-export.md). */
    adapter: orvletEngineAdapterIdSchema.optional(),
    /** Stacked adapters with weights; excludes `adapter` (specs/train-and-export.md). */
    adapters: orvletEngineAdapterStackSchema.optional(),
    /** Continuous batching (GGUF and qualified MLX text models): requests served at once (specs/orvlet-engine-serving.md). */
    parallel: z
      .number()
      .int()
      .min(ORVLET_ENGINE_PARALLEL.min)
      .max(ORVLET_ENGINE_PARALLEL.max)
      .optional(),
    flashAttention: orvletEngineFlashAttentionSchema.optional(),
    prefillChunk: orvletEnginePrefillChunkSchema.optional(),
    /** GGUF context shift (specs/orvlet-engine-context-shift.md). */
    contextShift: z.boolean().optional(),
    /** MLX compiled sampling graphs, off unless true (specs/orvlet-engine-compiled-graph-cache-row-1111.md). */
    compiledGraphs: z.boolean().optional(),
    /** Batch-invariant results for a parallel MLX load, off unless true (row 1691, specs/orvlet-engine-deepinfer-rows-1691-1694.md). */
    batchInvariant: z.boolean().optional(),
    ...orvletEnginePerformanceFields,
    ...orvletEnginePrecisionAndBatchFields,
    /** GGUF CPU/Metal layer map (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md). */
    cpuLayerRanges: orvletEngineLayerRangesSchema.optional(),
    /** Device and model identity for a measured layer map. */
    topologyTuning: orvletEngineTopologyTuningBindingSchema.optional(),
    keepLoaded: z.boolean().optional(),
    idleUnloadSeconds: z.number().int().min(0).max(86_400).optional(),
  })
  .strict()
  .superRefine((preset, context) => {
    orvletEnginePrecisionAndBatchIssues(preset, context);
    const cutoff = orvletEngineDraftCutoffProblem(preset);
    if (cutoff) context.addIssue({ code: "custom", path: ["draftMinTokens"], message: cutoff });
    if (preset.kvCacheMode && preset.kvBits !== undefined && preset.kvBits !== 16) {
      context.addIssue({
        code: "custom",
        path: ["kvCacheMode"],
        message: "TurboQuant cannot be combined with a separate quantized KV precision.",
      });
    }
    if (preset.kvCacheMode && preset.draftModel) {
      context.addIssue({
        code: "custom",
        path: ["kvCacheMode"],
        message: "TurboQuant cannot be combined with draft-model speculation.",
      });
    }
    if (preset.mtpDepth !== undefined && preset.draftModel) {
      context.addIssue({
        code: "custom",
        path: ["mtpDepth"],
        message: "Choose a draft model or native MTP, not both.",
      });
    }
    if (preset.kvCacheMode && preset.mtpDepth !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["mtpDepth"],
        message: "TurboQuant cannot be combined with native MTP.",
      });
    }
    for (const issue of mtpAssistantIssues(preset)) context.addIssue({ code: "custom", path: ["mtpAssistant"], message: issue });
    if (preset.mtpTuning && preset.mtpTuning.depth !== (preset.mtpDepth ?? null)) {
      context.addIssue({
        code: "custom",
        path: ["mtpTuning"],
        message: "The tuned MTP depth does not match mtpDepth.",
      });
    }
    for (const issue of selfSpeculationIssues(preset)) context.addIssue({ code: "custom", path: ["selfSpeculation"], message: issue });
    for (const issue of layerMapIssues(preset)) context.addIssue({ code: "custom", path: ["cpuLayerRanges"], message: issue });
    for (const issue of weightBitsIssues(preset)) context.addIssue({ code: "custom", path: ["weightBits"], message: issue });
  });
export type OrvletEnginePreset = z.infer<typeof orvletEnginePresetSchema>;

/**
 * Why a Gemma 4 assistant choice cannot load with the other settings it is saved with
 * (specs/orvlet-engine-gemma4-mtp-v153-row-1274.md). The engine stays authoritative.
 */
export function mtpAssistantIssues(value: { mtpAssistant?: string; mtpDepth?: number; model?: string }): string[] {
  if (!value.mtpAssistant) return [];
  const issues: string[] = [];
  if (value.mtpDepth === undefined) issues.push("An MTP assistant needs an MTP depth.");
  if (value.model !== undefined && value.mtpAssistant === value.model) issues.push("The MTP assistant must differ from the model.");
  return issues;
}

/** Why an MTP-head adapter cannot load with the other settings (row 523). The engine re-checks identity. */
export function mtpAdapterIssues(value: { mtpAdapter?: string; mtpDepth?: number; mtpAssistant?: string }): string[] {
  if (!value.mtpAdapter) return [];
  const issues: string[] = [];
  if (value.mtpDepth === undefined) issues.push("An MTP adapter needs an MTP depth on the model's own MTP head.");
  if (value.mtpAssistant) issues.push("An MTP adapter cannot be combined with an MTP assistant.");
  return issues;
}

/** Why a self-speculation choice cannot load with the other settings it is saved with. */
function selfSpeculationIssues(value: {
  selfSpeculation?: OrvletEngineSelfSpeculation; mtpDepth?: number; draftModel?: string;
  kvCacheMode?: OrvletEngineKvCacheMode; parallel?: number;
}): string[] {
  if (!value.selfSpeculation) return [];
  const issues: string[] = [];
  if (value.mtpDepth !== undefined || value.draftModel)
    issues.push("Choose one of self-speculation, native MTP or a draft model.");
  if (value.kvCacheMode) issues.push("Self-speculation runs on GGUF models; TurboQuant is for MLX models.");
  if ((value.parallel ?? 1) > 1) issues.push("Self-speculation needs one request at a time; set parallel to 1.");
  return issues;
}

/** Why a preset's layer map cannot load with its other settings. */
function layerMapIssues(value: {
  cpuLayerRanges?: readonly { start: number; end: number }[];
  topologyTuning?: { cpuLayerRanges: readonly { start: number; end: number }[] };
  gpuLayers?: number;
}): string[] {
  const issues: string[] = [];
  if (value.cpuLayerRanges?.length && value.gpuLayers !== undefined)
    issues.push("A CPU layer map places its own layers; remove GPU layers.");
  if (value.topologyTuning && !sameLayerRanges(value.topologyTuning.cpuLayerRanges, value.cpuLayerRanges))
    issues.push("The tuned layer map does not match cpuLayerRanges.");
  return issues;
}

export const orvletEnginePresetsSchema = z
  .array(orvletEnginePresetSchema)
  .max(ORVLET_ENGINE_MAX_PRESETS);

/**
 * Problems a list of presets has before it is saved: duplicate aliases, two sets of defaults for one
 * model, draft tokens without a draft model, a draft equal to its model. The engine also checks the
 * models exist and that an alias is not a model id, and reports those in `status.presetErrors`.
 */
export function orvletEnginePresetProblems(presets: readonly OrvletEnginePreset[]): string[] {
  const problems: string[] = [];
  const aliases = new Set<string>();
  const defaults = new Set<string>();
  for (const preset of presets) {
    const name = preset.alias ? `The preset "${preset.alias}"` : `The defaults for ${preset.model}`;
    if (preset.alias) {
      if (aliases.has(preset.alias)) problems.push(`Two presets are named "${preset.alias}".`);
      aliases.add(preset.alias);
    } else {
      if (defaults.has(preset.model)) problems.push(`${preset.model} has two sets of defaults.`);
      defaults.add(preset.model);
    }
    if (preset.draftTokens !== undefined && !preset.draftModel)
      problems.push(`${name}: draft tokens need a draft model.`);
    if (preset.draftModel && preset.draftModel === preset.model)
      problems.push(`${name}: the draft model must differ from the model.`);
    if (preset.kvCacheMode && preset.kvBits !== undefined && preset.kvBits !== 16) {
      problems.push(
        `${name}: TurboQuant cannot be combined with a separate quantized KV precision.`,
      );
    }
    if (preset.kvCacheMode && preset.draftModel) {
      problems.push(`${name}: TurboQuant cannot be combined with draft-model speculation.`);
    }
    if (preset.mtpDepth !== undefined && preset.draftModel)
      problems.push(`${name}: choose a draft model or native MTP, not both.`);
    if (preset.kvCacheMode && preset.mtpDepth !== undefined)
      problems.push(`${name}: TurboQuant cannot be combined with native MTP.`);
    if (preset.draftModel && preset.kvBits !== undefined && preset.kvBits !== 16) {
      problems.push(`${name}: a draft model needs a 16-bit key/value cache.`);
    }
    if (preset.adapter && preset.adapters)
      problems.push(`${name}: name one adapter or a stack, not both.`);
    for (const issue of selfSpeculationIssues(preset)) problems.push(`${name}: ${issue}`);
    for (const issue of layerMapIssues(preset)) problems.push(`${name}: ${issue}`);
    for (const issue of weightBitsIssues(preset)) problems.push(`${name}: ${issue}`);
  }
  return problems;
}

/** Settings a Load names besides the context (the context stays its own argument). */
export const orvletEngineLoadOptionsSchema = z
  .object({
    kvBits: orvletEngineKvBitsSchema.optional(),
    weightBits: orvletEngineWeightBitsSchema.optional(),
    kvCacheMode: orvletEngineKvCacheModeSchema.optional(),
    draftModel: z.string().min(1).max(2048).optional(),
    draftTokens: z
      .number()
      .int()
      .min(ORVLET_ENGINE_DRAFT_TOKENS.min)
      .max(ORVLET_ENGINE_DRAFT_TOKENS.max)
      .optional(),
    /** Same-target MTP proposals per verification round. */
    mtpDepth: z.number().int().min(1).max(3).optional(),
    /** An installed Gemma 4 assistant checkpoint drafting at `mtpDepth` (row 1274). */
    mtpAssistant: z.string().min(1).max(2048).optional(),
    /** A trained MTP-head adapter for the target's own head at `mtpDepth` (row 523, specs/train-mtp-adapters.md). */
    mtpAdapter: orvletEngineAdapterIdSchema.optional(),
    /** A trained adapter to apply at load; a load setting only (specs/train-and-export.md). */
    adapter: orvletEngineAdapterIdSchema.optional(),
    /** Stacked adapters with weights; excludes `adapter` (specs/train-and-export.md). */
    adapters: orvletEngineAdapterStackSchema.optional(),
    /** Continuous batching slots, 1–8, for GGUF and qualified MLX text models (specs/orvlet-engine-serving.md). */
    parallel: z
      .number()
      .int()
      .min(ORVLET_ENGINE_PARALLEL.min)
      .max(ORVLET_ENGINE_PARALLEL.max)
      .optional(),
    flashAttention: orvletEngineFlashAttentionSchema.optional(),
    prefillChunk: orvletEnginePrefillChunkSchema.optional(),
    /** Row 2200: the user confirmed a context above the recommended 262,144-token limit. */
    acknowledgeBeyondRecommendedContext: z.boolean().optional(),
    contextShift: z.boolean().optional(),
    compiledGraphs: z.boolean().optional(),
    batchInvariant: z.boolean().optional(),
    /**
     * Paged MLX key/value cache in 16-token pages (specs/orvlet-engine-paged-kv-row-1121.md); with a
     * draft model, qualified paged speculation (row 1272). 16-bit cache, one request at a time.
     */
    pagedKVCache: z.boolean().optional(),
    ...orvletEnginePerformanceFields,
    ...orvletEngineAdditionalLoadFields,
    selfSpeculation: orvletEngineSelfSpeculationSchema.optional(),
  })
  .strict()
  .superRefine((options, context) => {
    orvletEnginePrecisionAndBatchIssues(options, context);
    if (options.kvHotCacheMB && (!options.pagedKVCache || options.draftModel || (options.parallel ?? 1) > 1)) {
      context.addIssue({ code: "custom", path: ["kvHotCacheMB"], message: "The hot tier needs a paged cache, one request at a time and no draft model." });
    }
    if (options.fusedDecode && options.pagedKVCache) {
      context.addIssue({ code: "custom", path: ["fusedDecode"], message: "Fused decode requires the non-paged MLX load path." });
    }
    if (options.kvPoolTokens && (options.parallel ?? 1) <= 1) {
      context.addIssue({ code: "custom", path: ["kvPoolTokens"], message: "The GGUF KV pool needs more than one parallel request." });
    }
    const cutoff = orvletEngineDraftCutoffProblem(options);
    if (cutoff) context.addIssue({ code: "custom", path: ["draftMinTokens"], message: cutoff });
    for (const issue of selfSpeculationIssues(options)) context.addIssue({ code: "custom", path: ["selfSpeculation"], message: issue });
    for (const issue of weightBitsIssues(options)) context.addIssue({ code: "custom", path: ["weightBits"], message: issue });
    if (options.kvCacheMode && options.kvBits !== undefined && options.kvBits !== 16) {
      context.addIssue({
        code: "custom",
        path: ["kvCacheMode"],
        message: "TurboQuant cannot be combined with a separate quantized KV precision.",
      });
    }
    if (options.kvCacheMode && options.draftModel) {
      context.addIssue({
        code: "custom",
        path: ["kvCacheMode"],
        message: "TurboQuant cannot be combined with draft-model speculation.",
      });
    }
    if (options.mtpDepth !== undefined && options.draftModel) {
      context.addIssue({
        code: "custom",
        path: ["mtpDepth"],
        message: "Choose a draft model or native MTP, not both.",
      });
    }
    if (options.kvCacheMode && options.mtpDepth !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["mtpDepth"],
        message: "TurboQuant cannot be combined with native MTP.",
      });
    }
    for (const issue of mtpAssistantIssues(options)) context.addIssue({ code: "custom", path: ["mtpAssistant"], message: issue });
    for (const issue of mtpAdapterIssues(options)) context.addIssue({ code: "custom", path: ["mtpAdapter"], message: issue });
    const pagedProblem = options.pagedKVCache ? orvletEnginePagedKVCacheProblem(options) : undefined;
    if (pagedProblem) context.addIssue({ code: "custom", path: ["pagedKVCache"], message: pagedProblem });
  });
export type OrvletEngineLoadOptions = z.infer<typeof orvletEngineLoadOptionsSchema>;

// Benchmark settings, runs and receipts (specs/orvlet-engine-runtime-parity.md, "Benchmark stages").
export * from "./orvlet-engine-benchmark-receipt.js";

export { describeOrvletEngineBenchmark } from "./orvlet-engine-benchmark-description.js";

export * from "./orvlet-engine-mtp-tuning.js";
export * from "./orvlet-engine-load-checks.js";

/** The Calibrate action's measured draft-tree cost table (specs/orvlet-engine-dynamic-draft-trees.md). */
const draftTreeRowsSchema = z.array(z.array(z.number().positive().finite()).min(1).max(32)).length(2);
export const orvletEngineDraftTreeCalibrationSchema = z.object({
  model: z.string().min(1).max(2048),
  table: z.object({
    version: z.number().int().positive(),
    chip: z.string().min(1).max(256),
    targetIdentity: z.string().min(1).max(512),
    headIdentity: z.string().min(1).max(4096),
    contexts: z.array(z.number().int().nonnegative()).length(2),
    verifyWidths: z.array(z.number().int().positive()).min(1).max(32),
    verifyMilliseconds: draftTreeRowsSchema,
    draftWidths: z.array(z.number().int().positive()).min(1).max(16),
    draftMilliseconds: draftTreeRowsSchema,
    measuredAt: z.number().nonnegative(),
    engineVersion: z.string().max(256),
  }).strict(),
  savedPath: z.string().max(4096).nullish(),
  seconds: z.number().nonnegative(),
}).strict();
export type OrvletEngineDraftTreeCalibration = z.infer<typeof orvletEngineDraftTreeCalibrationSchema>;

/** One line for the Local models card: how the measured tables read. */
export function describeOrvletEngineDraftTreeCalibration(value: OrvletEngineDraftTreeCalibration): string {
  const [small] = value.table.verifyMilliseconds;
  const one = small![0]!, widest = small![small!.length - 1]!;
  return `Draft trees calibrated on ${value.table.chip} in ${value.seconds.toFixed(1)} s: one target pass ${one.toFixed(1)} ms, `
    + `${value.table.verifyWidths[value.table.verifyWidths.length - 1]} tokens ${widest.toFixed(1)} ms. `
    + "Greedy requests without a seed now verify a draft tree; seeded and sampled requests keep the chain.";
}
