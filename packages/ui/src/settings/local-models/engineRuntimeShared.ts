import { advancedLoadFields, type EngineAdvancedLoadDraft } from "./engineAdvancedLoadModel.js";
/* oxlint-disable eslint(max-lines) -- the load-request model, context choices and memory fit rules stay together so a UI option cannot drift from what the engine is sent. */
/**
 * Pure helpers for the Orvlet Engine card's load options and presets editor
 * (specs/orvlet-engine-runtime-parity.md, "Load options on Local models" and "Presets").
 */
import type { OrvletEngineModel, OrvletEngineStatus } from "@orvlet/shared/orvlet-engine";
import type { ModelFitInput } from "@orvlet/shared";
import { engineFormatFamily, libraryFitInput } from "../model-library/modelLibraryShared.js";
import {
  ORVLET_ENGINE_DRAFT_TOKENS,
  describeOrvletEngineAttentionKernel,
  orvletEnginePagedKVCacheProblem,
  type OrvletEngineFlashAttention,
  type OrvletEngineKvCacheMode,
  type OrvletEngineKvBits,
  type OrvletEngineLoadOptions,
  type OrvletEngineMmap,
  type OrvletEngineSelfSpeculation,
  type OrvletEngineWeightBits,
} from "@orvlet/shared/orvlet-engine-runtime";

import { describeAdapterStack, formatIdle } from "./engineRuntimePresetHelpers.js";
export {
  describeAdapterStack,
  describePreset,
  emptyPresetForm,
  formToPreset,
  presetToForm,
  savePreset,
  type EnginePresetForm,
} from "./engineRuntimePresetHelpers.js";

/** Context choices: the longest that fits, or a fixed window. */
export const ENGINE_CONTEXT_CHOICES: readonly { value: string; label: string; tokens?: number }[] =
  [
    { value: "auto", label: "Longest that fits" },
    { value: "4096", label: "4K", tokens: 4096 },
    { value: "8192", label: "8K", tokens: 8192 },
    { value: "16384", label: "16K", tokens: 16_384 },
    { value: "32768", label: "32K", tokens: 32_768 },
    { value: "65536", label: "64K", tokens: 65_536 },
    { value: "131072", label: "128K", tokens: 131_072 },
  ];

/** Row 2200: beyond Flint's recommended window, up to the 524,288-token extended ceiling. */
export const ENGINE_EXTENDED_CONTEXT_CHOICES: readonly { value: string; label: string; tokens: number }[] = [
  { value: "262144", label: "256K (recommended limit)", tokens: 262_144 },
  { value: "524288", label: "512K (above the recommended limit)", tokens: 524_288 },
];

/** Row 2200: Flint's recommended window and the extended ceiling a confirmed load may reach. */
export const ENGINE_RECOMMENDED_CONTEXT_TOKENS = 262_144;
export const ENGINE_EXTENDED_CONTEXT_CEILING_TOKENS = 524_288;

/** Whether choosing this context needs the confirmation that names the recommended limit. */
export function contextChoiceNeedsConfirmation(
  choice: { tokens?: number } | undefined,
): boolean {
  return (choice?.tokens ?? 0) > ENGINE_RECOMMENDED_CONTEXT_TOKENS;
}

/**
 * The context choices a model can actually take (row 2200): the standard set, plus the extended
 * choices up to its trained window or explicit native extension. Native load admission remains authoritative.
 */
export function engineContextChoices(
  model: Pick<OrvletEngineModel, "contextTokens" | "extendedContextTokens">,
): readonly { value: string; label: string; tokens?: number }[] {
  const ceiling = Math.max(model.contextTokens ?? 0, model.extendedContextTokens ?? 0);
  const extended = ENGINE_EXTENDED_CONTEXT_CHOICES.filter((choice) => choice.tokens <= ceiling);
  return [...ENGINE_CONTEXT_CHOICES, ...extended];
}

export const ENGINE_KV_CHOICES: readonly { value: string; label: string }[] = [
  { value: "16", label: "16-bit" },
  { value: "8", label: "8-bit" },
  { value: "4", label: "4-bit" },
  { value: "turbo-quant-balanced", label: "TurboQuant balanced (8-bit keys, 3-bit values)" },
];

/** Weight precision at load (specs/orvlet-engine-in-situ-quantization-row-1207.md). */
export const ENGINE_WEIGHT_CHOICES: readonly { value: string; label: string }[] = [
  { value: "16", label: "Model's own precision" },
  { value: "8", label: "8-bit (quantize at load)" },
  { value: "4", label: "4-bit (quantize at load)" },
];

/**
 * Whether Load can quantize this model's weights: a full-precision MLX chat model. GGUF and quantized
 * models keep their own precision. A vision or audio model loads text-only when its family has a text
 * implementation; the engine refuses one that has none, and checks the files again.
 */
export function weightQuantizationEligible(model: OrvletEngineModel): boolean {
  return engineFormatFamily(model.format) === "mlx" && model.kind === "chat" && !model.quantization;
}

/** Whether a quantized-weight load of this model drops its image or audio input. */
function weightQuantizationTextOnly(model: OrvletEngineModel): boolean {
  const capabilities = model.capabilities ?? [];
  return capabilities.includes("vision") || capabilities.includes("audio");
}

export const ENGINE_FLASH_ATTENTION_CHOICES: readonly {
  value: OrvletEngineFlashAttention;
  label: string;
}[] = [
  { value: "auto", label: "Automatic" },
  { value: "on", label: "On" },
  { value: "off", label: "Off (GGUF)" },
];

/**
 * GGUF draft-model-free self-speculation strategies
 * (specs/orvlet-engine-self-speculative-decoding-v153-row-1224.md).
 */
export const ENGINE_SELF_SPECULATION_CHOICES: readonly { value: OrvletEngineSelfSpeculation; label: string }[] = [
  { value: "ngram-simple", label: "N-gram (simple lookup)" },
  { value: "ngram-map-k", label: "N-gram (indexed lookup)" },
  { value: "ngram-mod", label: "N-gram (long repeats)" },
];

/** Prefill chunk choices ("default" is the engine's 512). */
export const ENGINE_PREFILL_CHUNK_CHOICES: readonly { value: string; label: string }[] = [
  { value: "default", label: "Default (512)" },
  { value: "128", label: "128 tokens" },
  { value: "256", label: "256 tokens" },
  { value: "1024", label: "1,024 tokens" },
  { value: "2048", label: "2,048 tokens" },
];

/** Parallel request choices: requests served at once ("1" is one at a time). */
export const ENGINE_PARALLEL_CHOICES: readonly { value: string; label: string }[] = [
  { value: "1", label: "One at a time" },
  { value: "2", label: "2 at once" },
  { value: "4", label: "4 at once" },
  { value: "8", label: "8 at once" },
];

/** Memory mapping choices for GGUF weights. */
export const ENGINE_MMAP_CHOICES: readonly { value: OrvletEngineMmap; label: string }[] = [
  { value: "auto", label: "Automatic" },
  { value: "on", label: "On" },
  { value: "off", label: "Off" },
];

/** Adaptive draft cut-off choices ("off" drafts a fixed number of tokens). */
export const ENGINE_DRAFT_CUTOFF_CHOICES: readonly { value: string; label: string }[] = [
  { value: "off", label: "Off (fixed length)" },
  { value: "0.3", label: "Below 30%" },
  { value: "0.5", label: "Below 50%" },
  { value: "0.7", label: "Below 70%" },
  { value: "0.9", label: "Below 90%" },
];

/** A whole number from a text field within `min`…`max`, or undefined when empty or invalid. */
export function wholeNumberChoice(text: string | undefined, min: number, max: number): number | undefined {
  if (!text || !/^\d+$/u.test(text.trim())) return undefined;
  const value = Number(text.trim());
  return value >= min && value <= max ? value : undefined;
}

export interface EngineLoadChoices extends EngineAdvancedLoadDraft {
  readonly context: string;
  /** Row 2200: set only after the user confirmed a context above the recommended 256K limit. */
  readonly acknowledgeBeyondRecommendedContext?: boolean;
  /** Maximum memory for this load in GiB as typed (empty is no limit): the context is fitted to it (row 2483). */
  readonly maxMemoryGiB?: string;
  readonly kvBits: OrvletEngineKvBits;
  /** Weight precision at load; 16 or absent keeps the model's own precision. */
  readonly weightBits?: OrvletEngineWeightBits;
  /** Requests served at once, 1–8 (specs/orvlet-engine-serving.md); absent or 1 is one at a time. */
  readonly parallel?: number;
  /** Named MLX cache strategy; unset for the legacy 16/8/4-bit modes. */
  readonly kvCacheMode?: OrvletEngineKvCacheMode;
  /** Flash attention (specs/orvlet-engine-runtime-parity.md); off applies to GGUF models only. */
  readonly flashAttention?: OrvletEngineFlashAttention;
  /** Prompt tokens per prefill forward; "default" or absent is the engine's default. */
  readonly prefillChunk?: string;
  /** GGUF context shift (specs/orvlet-engine-context-shift.md). */
  readonly contextShift?: boolean;
  /** MLX compiled sampling graphs (specs/orvlet-engine-compiled-graph-cache-row-1111.md); off unless true. */
  readonly compiledGraphs?: boolean;
  /** Batch-invariant results for parallel MLX text loads (row 1691). */
  readonly batchInvariant?: boolean;
  /** Paged MLX key/value cache in 16-token pages (specs/orvlet-engine-paged-kv-row-1121.md). */
  readonly pagedKVCache?: boolean;
  /**
   * GGUF performance controls (specs/orvlet-engine-gguf-performance-and-adaptive-draft.md): Metal
   * layers and worker threads as typed (empty is the default), memory mapping and locking.
   */
  readonly gpuLayers?: string;
  readonly cpuThreads?: string;
  /** Row 2452: GPU power cap in watts as typed (empty is no cap). */
  readonly powerLimitWatts?: string;
  readonly mmap?: OrvletEngineMmap;
  readonly mlock?: boolean;
  /** Adaptive draft cut-off probability as a choice value ("off" or absent is a fixed length). */
  readonly draftCutoff?: string;
  /** A draft model's id, or "" for none. */
  readonly draftModel: string;
  readonly draftTokens: number;
  /**
   * Native MTP depth. Absent means "auto": the model's built-in MTP head is used at depth 1 (row
   * 2454); `mtpExplicit` records that the user chose this control, including choosing Off.
   */
  readonly mtpDepth?: number;
  readonly mtpExplicit?: boolean;
  /** GGUF self-speculation strategy (row 1224); excludes `mtpDepth`. */
  readonly selfSpeculation?: OrvletEngineSelfSpeculation;
}

/** The depth a model's own MTP head drafts at when nobody turned it off (row 2454). */
export const DEFAULT_MODEL_MTP_DEPTH = 1;

/**
 * The native MTP depth a load uses (row 2454): the user's explicit choice, else the model's own MTP
 * head at `DEFAULT_MODEL_MTP_DEPTH`. A draft model, self-speculation, TurboQuant or the paged cache
 * cannot run with it, so those choices leave it out instead of failing the load. Pure.
 */
export function effectiveMtpDepth(
  model: Pick<OrvletEngineModel, "mtp">,
  choices: EngineLoadChoices,
): number | undefined {
  if (choices.mtpExplicit) return choices.mtpDepth;
  if (choices.mtpDepth !== undefined) return choices.mtpDepth;
  if (model.mtp !== true) return undefined;
  if (choices.draftModel && choices.draftModel !== "") return undefined;
  if (choices.selfSpeculation !== undefined) return undefined;
  if (choices.kvCacheMode !== undefined) return undefined;
  if (choices.pagedKVCache === true) return undefined;
  if (choices.weightBits !== undefined && choices.weightBits !== 16) return undefined;
  return DEFAULT_MODEL_MTP_DEPTH;
}

export const DEFAULT_ENGINE_LOAD_CHOICES: EngineLoadChoices = {
  context: "auto",
  kvBits: 16,
  flashAttention: "auto",
  draftModel: "",
  draftTokens: ORVLET_ENGINE_DRAFT_TOKENS.default,
};

/** A retained extended choice cannot raise the trained ceiling without acknowledgement. */
function selectedLoadContext(model: OrvletEngineModel, choices: EngineLoadChoices): number | undefined {
  const tokens = engineContextChoices(model).find((choice) => choice.value === choices.context)?.tokens;
  const ceiling = choices.acknowledgeBeyondRecommendedContext === true
    ? Math.max(model.contextTokens ?? 0, model.extendedContextTokens ?? 0) || undefined
    : model.contextTokens;
  return tokens !== undefined && ceiling ? Math.min(tokens, ceiling) : tokens;
}

/**
 * The memory estimate of loading `model` with these Load options: the chosen context (capped at its
 * admitted window; Longest that fits estimates at the serving context) and KV cache precision. Pure.
 */
export function loadOptionsFitInput(
  model: OrvletEngineModel,
  totalMemoryBytes: number | undefined,
  choices: EngineLoadChoices,
): ModelFitInput {
  const tokens = selectedLoadContext(model, choices);
  const estimateModel = tokens && tokens > (model.contextTokens ?? 0) ? { ...model, contextTokens: tokens } : model;
  const weightBits = weightQuantizationEligible(model) ? (choices.weightBits ?? 16) : 16;
  return libraryFitInput(estimateModel, totalMemoryBytes, tokens ?? "serving", choices.kvBits, weightBits);
}

/** Exact installed declaration used for routing only. Native load owns graph admission. */
export function installedDraftDeclaration(model: OrvletEngineModel | undefined) {
  return model?.accelerationComponents?.find((component) =>
    component.storage === "standalone" && component.kind !== "native-mtp");
}

/**
 * Whether the current speculation selection (draft checkpoint, EAGLE-3 assistant, or MTP depth)
 * differs from the loaded model's active speculation state so the Reload button must be shown.
 */
export function speculationSelectionChanged(
  loaded: OrvletEngineStatus["model"] | undefined,
  modelId: string,
  choices: EngineLoadChoices,
  installedModels: readonly OrvletEngineModel[],
): boolean {
  if (!loaded || loaded.id !== modelId) return false;
  const loadedDraftOrAssistant = loaded.draftModel ?? loaded.mtpAssistant ?? "";
  if (loadedDraftOrAssistant !== choices.draftModel) return true;
  const selectedDraft = choices.draftModel
    ? installedModels.find((entry) => entry.id === choices.draftModel)
    : undefined;
  const isAssistant =
    installedDraftDeclaration(selectedDraft)?.selectionField === "mtpAssistant" ||
    (Boolean(loaded.mtpAssistant) && choices.draftModel === loaded.mtpAssistant);
  if (isAssistant) {
    return (loaded.mtpDepth ?? undefined) !== (choices.mtpDepth ?? 1);
  }
  return (
    choices.mtpExplicit === true &&
    !choices.draftModel &&
    (loaded.mtpDepth ?? undefined) !== choices.mtpDepth
  );
}

/**
 * Chat models other than `model` that can draft for it: smaller models in its format (an MLX draft for an
 * MLX model, a GGUF draft for a GGUF model; specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md).
 * Without a target, every MLX or GGUF chat model. The engine checks the vocabulary.
 */
export function draftCandidates(
  models: readonly OrvletEngineModel[],
  model?: OrvletEngineModel,
): OrvletEngineModel[] {
  return models.filter(
    (candidate) =>
      (candidate.kind === "chat" || installedDraftDeclaration(candidate) !== undefined) &&
      engineFormatFamily(candidate.format) !== undefined &&
      candidate.id !== model?.id &&
      (model === undefined ||
        (engineFormatFamily(candidate.format) === engineFormatFamily(model.format) && candidate.sizeBytes < model.sizeBytes)),
  );
}

/**
 * What Load sends for `model` with these choices. GGUF models take the context, flash attention, their
 * own MTP layers (`mtpDepth`), a self-speculation strategy or a GGUF draft model found in `models`
 * (llama.cpp keeps a 16-bit cache; specs/orvlet-engine-gguf-speculative-decoding-v153-row-653.md); MLX
 * always uses its fused attention kernel, so flash attention is not sent for MLX. A draft needs a 16-bit
 * cache, so a quantized MLX cache wins and the draft is left out, which the card says.
 */
const MLX_GPU_LAYERS_FAMILY = /(?:^|[^a-z0-9])(qwen3|llama)/iu;

export function isMlxGpuLayersEligibleModel(model: Pick<OrvletEngineModel, "id" | "name">): boolean {
  return MLX_GPU_LAYERS_FAMILY.test(`${model.id} ${model.name ?? ""}`);
}

export function mlxGpuLayersRestriction(
  model: Pick<OrvletEngineModel, "id" | "name">,
  choices: EngineLoadChoices,
  options?: { draft?: string; mtpDepth?: number; batched?: number },
): string | undefined {
  if (!isMlxGpuLayersEligibleModel(model)) {
    return "MLX layer placement only supports Qwen3 and Llama models.";
  }
  const parallel = options?.batched ?? (choices.parallel !== undefined && choices.parallel > 1 ? choices.parallel : undefined);
  if (parallel !== undefined) {
    return "MLX GPU layers require one request at a time (Parallel requests = 1).";
  }
  const hasAsymmetricKv =
    choices.kvKeyBits !== undefined ||
    choices.kvValueBits !== undefined ||
    choices.kvValueMode !== undefined;
  if (choices.kvBits !== 16 || choices.kvCacheMode || hasAsymmetricKv) {
    return "MLX GPU layers require a 16-bit full-precision KV cache.";
  }
  if (options?.draft || choices.draftModel || (options?.mtpDepth ?? choices.mtpDepth) !== undefined) {
    return "MLX GPU layers cannot be combined with a draft model or native MTP.";
  }
  return undefined;
}

export function engineLoadRequest(
  model: OrvletEngineModel,
  choices: EngineLoadChoices,
  models: readonly OrvletEngineModel[] = [],
): { contextTokens?: number; options: OrvletEngineLoadOptions; note?: string } {
  const contextTokens = selectedLoadContext(model, choices);
  const chunk =
    choices.prefillChunk && choices.prefillChunk !== "default"
      ? { prefillChunk: Number(choices.prefillChunk) }
      : {};
  // Row 2200: the confirmation rides only a context above the recommended window.
  const acknowledgeBeyondRecommendedContext =
    choices.acknowledgeBeyondRecommendedContext === true && (contextTokens ?? 0) > ENGINE_RECOMMENDED_CONTEXT_TOKENS
      ? { acknowledgeBeyondRecommendedContext: true }
      : {};
  const parallel = choices.parallel !== undefined && choices.parallel > 1 ? choices.parallel : undefined;
  const gpuLayers = wholeNumberChoice(choices.gpuLayers, 0, 1024);
  const cpuThreads = wholeNumberChoice(choices.cpuThreads, 1, 1024);
  const powerLimitWatts = wholeNumberChoice(choices.powerLimitWatts, 2, 1000);
  const performance = {
    ...(gpuLayers !== undefined ? { gpuLayers } : {}),
    ...(cpuThreads !== undefined ? { cpuThreads } : {}),
    ...(choices.mmap && choices.mmap !== "auto" ? { mmap: choices.mmap } : {}),
    ...(choices.mlock ? { mlock: true } : {}),
  };
  const ggufOnlyNonLayerChosen =
    cpuThreads !== undefined ||
    (choices.mmap !== undefined && choices.mmap !== "auto") ||
    choices.mlock === true;
  // Native MTP depth (row 2454): the user's choice, else the model's own MTP head at depth 1.
  const mtpDepth = effectiveMtpDepth(model, choices);
  // A full-precision MLX folder is listed as "safetensors"; it takes the MLX branch too.
  if (engineFormatFamily(model.format) !== "mlx") {
    // Native MTP and self-speculation are one choice; native MTP wins when both are set.
    const speculation =
      mtpDepth !== undefined
        ? { mtpDepth }
        : choices.selfSpeculation
          ? { selfSpeculation: choices.selfSpeculation }
          : {};
    // A GGUF draft model (row 653): another GGUF chat model on this Mac, one request at a time, without
    // context shift, native MTP or self-speculation. It proposes a fixed draftTokens.
    const chosenDraft =
      choices.draftModel && choices.draftModel !== model.id
        ? models.find((candidate) => candidate.id === choices.draftModel)
        : undefined;
    const ggufDraft = chosenDraft?.kind === "chat" && chosenDraft.format === "gguf" ? chosenDraft.id : undefined;
    const draftConflict = mtpDepth !== undefined || choices.selfSpeculation !== undefined || choices.contextShift === true;
    const draft = ggufDraft && !draftConflict ? ggufDraft : undefined;
    return {
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      options: {
        ...advancedLoadFields(choices, model.format === "gguf"),
        ...acknowledgeBeyondRecommendedContext,
        ...(choices.kvCacheMode ? { kvCacheMode: choices.kvCacheMode } : {}),
        ...(choices.flashAttention && choices.flashAttention !== "auto"
          ? { flashAttention: choices.flashAttention }
          : {}),
        ...chunk,
        ...(choices.contextShift ? { contextShift: true } : {}),
        ...(parallel !== undefined && !draft ? { parallel } : {}),
        ...(powerLimitWatts !== undefined ? { powerLimitWatts } : {}),
        ...performance,
        ...speculation,
        ...(draft ? { draftModel: draft, draftTokens: choices.draftTokens } : {}),
      },
      ...(choices.kvCacheMode
        ? { note: "TurboQuant balanced requires an MLX model; this GGUF load will be rejected." }
        : mtpDepth !== undefined && choices.selfSpeculation
          ? { note: "Native MTP and self-speculation cannot run together; native MTP was used." }
          : choices.draftModel && choices.draftModel !== model.id && !ggufDraft
            ? { note: "GGUF models load with a 16-bit cache and no MLX draft model; choose a GGUF draft from the same family." }
            : ggufDraft && draftConflict
              ? { note: "A GGUF draft model cannot run with native MTP, self-speculation or context shift; the draft was left out." }
              : draft && parallel !== undefined
                ? { note: "Parallel requests cannot be combined with a GGUF draft model; they were left out." }
                : draft && choices.draftCutoff && choices.draftCutoff !== "off"
                  ? { note: "Stopping the draft when unsure applies to MLX drafts; the GGUF draft proposes a fixed number of tokens." }
                  : choices.kvBits !== 16
                    ? { note: "GGUF models load with a 16-bit cache." }
                    : choices.compiledGraphs
                      ? { note: "Compiled graphs are for MLX models; GGUF models load without them." }
                    : choices.batchInvariant
                      ? { note: "Batch-invariant results are for parallel MLX text models; GGUF loads without them." }
                    : choices.pagedKVCache
                      ? { note: "The paged KV cache is for MLX text models; GGUF loads without it." }
                    : choices.weightBits !== undefined && choices.weightBits !== 16
                      ? { note: "GGUF models load at their stored precision; weight quantization at load is for full-precision MLX text models." }
                      : {}),
    };
  }
  // An MLX model drafts with an MLX model; a GGUF draft found in `models` is left out (row 653).
  const ggufDraftForMlx =
    !!choices.draftModel && models.some((candidate) => candidate.id === choices.draftModel && candidate.format === "gguf");
  const draft =
    choices.draftModel && choices.draftModel !== model.id && choices.kvBits === 16 && !ggufDraftForMlx
      ? choices.draftModel
      : undefined;
  // MLX decode batching needs the 16-bit cache without TurboQuant, a draft model or native MTP.
  const batched =
    parallel !== undefined &&
    choices.kvBits === 16 &&
    !choices.kvCacheMode &&
    !draft &&
    mtpDepth === undefined
      ? parallel
      : undefined;
  // Weight quantization at load (row 1207): full-precision MLX text models, without a draft model or MTP.
  const weightBitsChosen = choices.weightBits !== undefined && choices.weightBits !== 16;
  const weightBitsConflict = draft !== undefined || mtpDepth !== undefined;
  const weightBits =
    weightBitsChosen && weightQuantizationEligible(model) && !weightBitsConflict ? choices.weightBits : undefined;
  const cutoff =
    draft && choices.draftCutoff && choices.draftCutoff !== "off" ? Number(choices.draftCutoff) : undefined;
  // The paged cache (row 1121) needs the 16-bit cache, one request at a time and no TurboQuant or native
  // MTP or load-time weight quantization (row 1207); with a draft model the engine qualifies paged
  // speculation (row 1272). A conflict leaves it out.
  const pagedProblem = choices.pagedKVCache
    ? orvletEnginePagedKVCacheProblem({
        kvBits: choices.kvBits,
        ...(choices.kvCacheMode ? { kvCacheMode: choices.kvCacheMode } : {}),
        ...(mtpDepth !== undefined ? { mtpDepth } : {}),
        ...(batched !== undefined ? { parallel: batched } : {}),
        ...(weightBits !== undefined ? { weightBits } : {}),
      })
    : undefined;
  const paged = choices.pagedKVCache === true && pagedProblem === undefined;
  const batchInvariant = choices.batchInvariant === true && batched !== undefined ? true : undefined;
  const mlxLayerRestriction =
    gpuLayers !== undefined ? mlxGpuLayersRestriction(model, choices, { draft, mtpDepth, batched }) : undefined;
  const forwardedMlxGpuLayers =
    gpuLayers !== undefined && mlxLayerRestriction === undefined ? gpuLayers : undefined;
  const isMlxQuantizedKv =
    choices.kvBits === 8 ||
    choices.kvBits === 4 ||
    (choices.kvKeyBits !== undefined && choices.kvKeyBits < 16) ||
    (choices.kvValueBits !== undefined && choices.kvValueBits < 16) ||
    choices.kvValueMode === "turbo-quant";
  const advanced = advancedLoadFields(
    {
      ...choices,
      textOnly: choices.textOnly && weightQuantizationTextOnly(model),
      kvGroupSize: isMlxQuantizedKv ? choices.kvGroupSize : undefined,
    },
    false,
  );
  const ggufOnlyChosen =
    ggufOnlyNonLayerChosen || (gpuLayers !== undefined && !isMlxGpuLayersEligibleModel(model));
  return {
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    options: {
      ...advanced,
      ...acknowledgeBeyondRecommendedContext,
      ...(choices.kvBits !== 16 ? { kvBits: choices.kvBits } : {}),
      ...(weightBits !== undefined ? { weightBits } : {}),
      ...(choices.kvCacheMode ? { kvCacheMode: choices.kvCacheMode } : {}),
      ...(forwardedMlxGpuLayers !== undefined ? { gpuLayers: forwardedMlxGpuLayers } : {}),
      ...(draft ? { draftModel: draft, draftTokens: choices.draftTokens } : {}),
      ...(cutoff !== undefined ? { draftMinContinueProbability: cutoff } : {}),
      ...(mtpDepth !== undefined ? { mtpDepth } : {}),
      ...(batched !== undefined ? { parallel: batched } : {}),
      ...(batchInvariant ? { batchInvariant: true } : {}),
      ...(paged ? { pagedKVCache: true } : {}),
      ...(powerLimitWatts !== undefined ? { powerLimitWatts } : {}),
      ...chunk,
      ...(choices.compiledGraphs ? { compiledGraphs: true } : {}),
    },
    ...(choices.kvCacheMode && choices.draftModel
      ? {
          note: "TurboQuant balanced cannot be combined with draft-model speculation. Choose one before loading.",
        }
      : choices.selfSpeculation
        ? { note: "Self-speculation is for GGUF models; MLX models use prompt lookup automatically." }
      : ggufDraftForMlx
        ? { note: "An MLX model drafts with another MLX text model; the GGUF draft was left out." }
      : choices.draftModel && choices.kvBits !== 16
          ? { note: "A draft model needs the 16-bit cache; it was left out." }
          : parallel !== undefined && batched === undefined
            ? {
                note: "Parallel requests on an MLX model need the 16-bit cache without TurboQuant, a draft model or native MTP; they were left out.",
              }
            : choices.batchInvariant && batched === undefined
              ? {
                  note: "Batch-invariant results need 2–8 parallel requests on an MLX text model; they were left out.",
                }
            : choices.flashAttention === "off"
              ? {
                  note: "MLX models always use their fused attention kernel; flash attention off applies to GGUF models.",
                }
              : choices.contextShift
                ? { note: "Context shift is for GGUF models; MLX models load without it." }
              : pagedProblem
                ? { note: `${pagedProblem} It was left out.` }
              : gpuLayers !== undefined && isMlxGpuLayersEligibleModel(model) && mlxLayerRestriction
                ? { note: `${mlxLayerRestriction} GPU layers were left out.` }
              : ggufOnlyChosen
                ? { note: "GPU layers, CPU threads, memory mapping and locking apply to GGUF models; MLX loads without them." }
                : weightBitsChosen && !weightQuantizationEligible(model)
                  ? { note: "This model is already quantized, so it loads at its own precision." }
                  : weightBitsChosen && weightBitsConflict
                    ? { note: "Weight quantization at load cannot run with a draft model or native MTP; the weights load at their own precision." }
                    : weightBits !== undefined && weightQuantizationTextOnly(model)
                      ? { note: "With quantized weights this model loads text-only; images and audio are refused." }
                      : {}),
  };
}

export function loadedAsymmetricKVLabel(model: NonNullable<OrvletEngineStatus["model"]>): string | undefined {
  if (model.kvKeyBits == null && model.kvValueBits == null && model.kvValueMode == null) return undefined;
  const keyBits = model.kvKeyBits ?? model.kvBits ?? 16;
  const turbo = model.kvValueMode === "turbo-quant";
  const valueBits = model.format === "gguf" && model.flashAttention === "off"
    ? 16 : model.kvValueBits ?? (turbo ? 4 : model.kvBits ?? 16);
  return `Q${keyBits} K + ${turbo ? "TQ" : "Q"}${valueBits} V`;
}

/** The loaded model's settings for its status line, e.g. "8-bit KV cache · draft Qwen3-0.6B (61% accepted)". */
export function loadedModelDetails(model: NonNullable<OrvletEngineStatus["model"]>): string[] {
  const details: string[] = [];
  if (model.alias) details.push(`preset ${model.alias}`);
  if (model.adapter) details.push(`adapter ${model.adapter}`);
  if (model.adapters?.length) details.push(`adapters ${describeAdapterStack(model.adapters)}`);
  if (model.isq) details.push(`${model.isq.bits}-bit weights (quantized at load)`);
  const asymmetricKV = loadedAsymmetricKVLabel(model);
  if (asymmetricKV) details.push(asymmetricKV);
  else if (model.kvBits && model.kvBits !== 16) details.push(`${model.kvBits}-bit KV cache`);
  if (model.denoisingSteps)
    details.push(
      model.denoisingThreshold != null
        ? `text diffusion: ${model.denoisingSteps} denoising steps per ${model.denoisingSteps}-token block (threshold ${model.denoisingThreshold})`
        : `text diffusion: ${model.denoisingSteps} denoising steps`,
    );
  if (model.kvCacheMode === "turbo-quant-balanced") details.push("TurboQuant balanced KV cache");
  if (model.flashAttention && model.flashAttention !== "auto")
    details.push(`flash attention ${model.flashAttention}`);
  // What that setting actually ran (specs/metal-flash-attention-toggle.md), shown for automatic too.
  if (model.attentionKernel) details.push(describeOrvletEngineAttentionKernel(model.attentionKernel));
  if (model.parallel && model.parallel > 1) details.push(`${model.parallel} requests at once`);
  if (model.prefillChunk) details.push(`prefill chunk ${model.prefillChunk}`);
  if (model.contextShift) details.push("context shift");
  if (model.compiledGraphs) details.push("compiled graphs");
  if (model.batchInvariant) details.push("batch-invariant results");
  if (model.pagedKVCache) {
    details.push(model.kvLivePages != null ? `paged KV cache (${model.kvLivePages} pages)` : "paged KV cache");
  }
  if (model.gpuLayers != null) {
    details.push(
      model.offloadedLayers != null && model.layerCount != null
        ? `${model.offloadedLayers} of ${model.layerCount} layers on GPU`
        : `${model.gpuLayers} GPU layers`,
    );
  }
  if (model.cpuThreads != null && (model.gpuLayers != null || model.mmap === "off" || model.mlock)) {
    details.push(`${model.cpuThreads} CPU threads`);
  }
  if (model.mmap && model.mmap !== "auto") details.push(`memory mapping ${model.mmap}`);
  if (model.mlock) details.push("memory locked");
  if (model.draftModel) {
    const acceptance =
      model.draftAcceptance != null
        ? ` (${Math.round(model.draftAcceptance * 100)}% accepted)`
        : "";
    details.push(`draft ${model.draftModel}${acceptance}`);
    if (model.draftMinContinueProbability != null) {
      const mean = model.draftMeanTokens != null ? `, ${model.draftMeanTokens.toFixed(1)} tokens per round` : "";
      details.push(`adaptive draft below ${Math.round(model.draftMinContinueProbability * 100)}%${mean}`);
    }
  }
  const percent = (value: number | null | undefined) =>
    value != null ? ` (${Math.round(value * 100)}% accepted)` : "";
  if (model.mtpDepth != null) details.push(`native MTP depth ${model.mtpDepth}${percent(model.mtpAcceptance)}`);
  if (model.selfSpeculation)
    details.push(`self-speculation ${model.selfSpeculation}${percent(model.selfSpeculationAcceptance)}`);
  const requested = model.mtpRequestedDepth != null ? ` ${model.mtpRequestedDepth}` : "";
  if (model.mtpTuningStale) {
    const where = model.mtpTuningStale === "device" ? "on another Mac" : "on other model files";
    details.push(`tuned MTP depth${requested} was measured ${where}; ordinary decoding until you tune again`);
  } else if (model.mtpUnavailable) details.push(`native MTP unavailable: ${model.mtpUnavailable}`);
  if (model.keepLoaded) details.push("kept loaded");
  else if (model.idleUnloadSeconds != null && model.idleUnloadSeconds > 0) {
    details.push(`unloads after ${formatIdle(model.idleUnloadSeconds)} idle`);
  }
  return details;
}

/** "Engine 0.1.0 · up 2h 5m · models unload after 15 min idle" (row 2713). */
export function formatEngineStatusLine(status: Pick<OrvletEngineStatus, "idleUnloadSeconds" | "uptimeSeconds">, version?: string): string {
  const parts: string[] = [];
  if (version) parts.push(`Engine ${version}`);
  if (status.uptimeSeconds !== undefined) {
    const minutes = Math.floor(status.uptimeSeconds / 60);
    const prefix = parts.length === 0 ? "Engine uptime:" : "up";
    parts.push(minutes < 1 ? `${prefix} under a minute` : minutes < 60 ? `${prefix} ${minutes}m` : `${prefix} ${Math.floor(minutes / 60)}h ${minutes % 60}m`);
  }
  parts.push(status.idleUnloadSeconds === 0 ? "models stay loaded" : `models unload after ${Math.round(status.idleUnloadSeconds / 60)} min idle`);
  return parts.join(" · ");
}
