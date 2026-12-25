// "Fits this Mac" estimate for a local model (specs/provider-neutral-models.md, "Local models page";
// specs/orvlet-engine.md, "Memory estimate"). Pure: callers pass the facts a runtime reported and
// this Mac's physical memory. Without a size the result is `unknown`; a size or KV cache derived
// from typical models rather than read from the model is passed as assumed and said so.

const GIB = 1024 * 1024 * 1024;

/** Share of physical memory up to which a model is shown as fitting. */
export const MODEL_FIT_COMFORTABLE_FRACTION = 0.6;
/** Share of physical memory up to which a model is shown as a tight fit. */
export const MODEL_FIT_TIGHT_FRACTION = 0.8;
/** Bytes per cached value: Ollama and llama.cpp keep an f16 KV cache by default. */
const KV_BYTES_PER_VALUE = 2;

export type ModelFitLevel = "fits" | "tight" | "too-large" | "unknown";

export interface ModelFitInput {
  /** Memory the runtime reports the loaded model uses (a measurement; includes its KV cache). */
  readonly loadedBytes?: number;
  /** Reported size of the weights (on disk or download total). */
  readonly weightsBytes?: number;
  /** KV cache bytes per token of context, when the runtime reports the model's shape. */
  readonly kvCacheBytesPerToken?: number;
  /** Context window the KV cache estimate assumes (the serving window). */
  readonly contextTokens?: number;
  /** Where `contextTokens` comes from when it is not the model's own serving window, for the tooltip. */
  readonly contextNote?: string;
  /** This Mac's physical memory. */
  readonly totalMemoryBytes?: number;
  /** Runtime memory beyond weights and KV cache (the Orvlet Engine: `ORVLET_ENGINE_OVERHEAD_BYTES`). */
  readonly overheadBytes?: number;
  /** The weights come from a parameter count and typical bits per weight, not from files. */
  readonly weightsAssumed?: boolean;
  /** How `weightsBytes` was derived when it is not the files' size (e.g. quantized at load), for the tooltip. */
  readonly weightsNote?: string;
  /** The KV cache per token comes from typical models of this size, not from the model's shape. */
  readonly kvCacheAssumed?: boolean;
  /** This view must have the KV cache at its selected context before it can claim a memory fit. */
  readonly requireKvCacheEstimate?: boolean;
}

export interface ModelFitEstimate {
  readonly level: ModelFitLevel;
  /** The estimate compared with physical memory; absent when unknown. */
  readonly requiredBytes?: number;
  /** The parts of `requiredBytes` (absent for a measured, loaded model). */
  readonly weightsBytes?: number;
  readonly kvCacheBytes?: number;
  readonly overheadBytes?: number;
  /** The context the KV cache estimate assumes. */
  readonly contextTokens?: number;
  /** `requiredBytes` as a share of physical memory (0–1+). */
  readonly share?: number;
  /** Part of the estimate is assumed from typical models (see the explanation). */
  readonly assumed?: boolean;
  /** One plain-English explanation for a tooltip. */
  readonly explanation: string;
}

function positive(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function formatMemoryGiB(bytes: number): string {
  return `${(bytes / GIB).toFixed(bytes >= 10 * GIB ? 0 : 1)} GB`;
}

/**
 * KV cache bytes per token from a model's shape: K and V for every layer and KV head, f16.
 * Returns undefined unless every factor is a positive number.
 */
export function kvCacheBytesPerToken(shape: {
  readonly layers?: number;
  readonly kvHeads?: number;
  readonly keyLength?: number;
  readonly valueLength?: number;
}): number | undefined {
  const layers = positive(shape.layers);
  const kvHeads = positive(shape.kvHeads);
  const keyLength = positive(shape.keyLength);
  const valueLength = positive(shape.valueLength) ?? keyLength;
  if (!layers || !kvHeads || !keyLength || !valueLength) return undefined;
  return layers * kvHeads * (keyLength + valueLength) * KV_BYTES_PER_VALUE;
}

export function estimateModelFit(input: ModelFitInput): ModelFitEstimate {
  const total = positive(input.totalMemoryBytes);
  const loaded = positive(input.loadedBytes);
  const weights = positive(input.weightsBytes);
  if (!total) return { level: "unknown", explanation: "This Mac's memory could not be read." };
  if (loaded === undefined && weights === undefined) {
    return { level: "unknown", explanation: "The runtime does not report this model's size, so its fit is unknown." };
  }
  if (
    loaded === undefined &&
    input.requireKvCacheEstimate &&
    (!positive(input.kvCacheBytesPerToken) || !positive(input.contextTokens))
  ) {
    return {
      level: "unknown",
      explanation: "The KV cache for this model at the selected context is unknown, so its memory fit cannot be determined.",
    };
  }
  let requiredBytes: number;
  let kvCacheBytes: number | undefined;
  let overheadBytes: number | undefined;
  let context: number | undefined;
  let basis: string;
  if (loaded !== undefined) {
    requiredBytes = loaded;
    basis = `Uses ${formatMemoryGiB(loaded)} while loaded, as the runtime reports`;
  } else {
    const perToken = positive(input.kvCacheBytesPerToken);
    context = positive(input.contextTokens);
    overheadBytes = positive(input.overheadBytes);
    kvCacheBytes = perToken && context ? Math.round(perToken * context) : undefined;
    requiredBytes = weights! + (kvCacheBytes ?? 0) + (overheadBytes ?? 0);
    const weightsText = `Weights ${input.weightsAssumed || input.weightsNote ? "about " : ""}${formatMemoryGiB(weights!)}${input.weightsAssumed ? " (assumed from its parameter count)" : ""}${input.weightsNote ? ` (${input.weightsNote})` : ""}`;
    const overheadText = overheadBytes !== undefined ? ` plus ${formatMemoryGiB(overheadBytes)} of runtime overhead` : "";
    basis =
      kvCacheBytes !== undefined
        ? `${weightsText} plus about ${formatMemoryGiB(kvCacheBytes)} of KV cache for a ${Math.round(context! / 1024)}K context${input.kvCacheAssumed ? " (assumed from typical models of its size; Details reads its shape)" : ""}${input.contextNote ? ` (${input.contextNote})` : ""}${overheadText}`
        : `${weightsText}${overheadText}; the KV cache for its context is not included because the runtime does not report the model's shape`;
  }
  const share = requiredBytes / total;
  const level: ModelFitLevel =
    share <= MODEL_FIT_COMFORTABLE_FRACTION ? "fits" : share <= MODEL_FIT_TIGHT_FRACTION ? "tight" : "too-large";
  const verdict =
    level === "fits"
      ? "leaves room for other apps"
      : level === "tight"
        ? "runs, but leaves little memory for other apps"
        : "is likely to swap or fail to load";
  return {
    level,
    requiredBytes,
    share,
    ...(loaded === undefined && weights !== undefined ? { weightsBytes: weights } : {}),
    ...(kvCacheBytes !== undefined ? { kvCacheBytes } : {}),
    ...(overheadBytes !== undefined ? { overheadBytes } : {}),
    ...(context !== undefined && kvCacheBytes !== undefined ? { contextTokens: context } : {}),
    ...(input.weightsAssumed || (input.kvCacheAssumed && kvCacheBytes !== undefined) ? { assumed: true } : {}),
    explanation: `${basis}: about ${Math.round(share * 100)}% of this Mac's ${formatMemoryGiB(total)}, which ${verdict}. This is an estimate; other apps, a quantized KV cache or a different context change it.`,
  };
}

// ── Orvlet Engine estimates (specs/orvlet-engine.md, "Memory estimate") ──

const MIB = 1024 * 1024;

/**
 * What the Orvlet Engine's governor reserves beyond weights and KV cache: 512 MiB with the model
 * and 2.5 GiB of working memory per turn.
 */
export const ORVLET_ENGINE_OVERHEAD_BYTES = 512 * MIB + 2.5 * GIB;

/** Bits per weight of common GGUF quantizations (llama.cpp's averages, including block scales). */
const GGUF_BITS_PER_WEIGHT: Readonly<Record<string, number>> = {
  IQ1_S: 1.56,
  IQ1_M: 1.75,
  IQ2_XXS: 2.06,
  IQ2_XS: 2.31,
  IQ2_S: 2.5,
  IQ2_M: 2.7,
  Q2_K: 2.63,
  IQ3_XXS: 3.06,
  IQ3_XS: 3.3,
  IQ3_S: 3.44,
  IQ3_M: 3.66,
  Q3_K_S: 3.5,
  Q3_K_M: 3.91,
  Q3_K_L: 4.27,
  IQ4_XS: 4.25,
  IQ4_NL: 4.5,
  Q4_0: 4.55,
  Q4_1: 5.0,
  Q4_K_S: 4.58,
  Q4_K_M: 4.85,
  Q5_0: 5.54,
  Q5_1: 6.0,
  Q5_K_S: 5.52,
  Q5_K_M: 5.69,
  Q6_K: 6.56,
  Q8_0: 8.5,
  UD_IQ1_S: 1.78,
  UD_IQ1_M: 1.98,
  UD_IQ2_XXS: 2.32,
  UD_IQ2_XS: 2.54,
  UD_IQ2_S: 2.71,
  UD_IQ2_M: 2.88,
  UD_Q2_K_XL: 3.08,
  UD_IQ3_XXS: 3.28,
  UD_IQ3_XS: 3.55,
  UD_IQ3_S: 3.78,
  UD_Q3_K_XL: 4.12,
  UD_IQ4_XS: 4.48,
  UD_Q4_K_XL: 4.98,
  UD_Q5_K_XL: 5.88,
  UD_Q6_K_XL: 6.72,
  UD_Q8_K_XL: 8.55,
  F16: 16,
  BF16: 16,
  F32: 32,
};

/** The quantization a GGUF search result is estimated at when it states none. */
export const DEFAULT_GGUF_QUANTIZATION = "Q4_K_M";

/**
 * Bits per weight for a quantization label: a GGUF type (`Q4_K_M`, `IQ3_XS`, `BF16`) or an MLX
 * label (`4-bit`, `8bit`). Undefined when the label is not recognized.
 */
export function quantizationBitsPerWeight(label: string | null | undefined): number | undefined {
  if (!label) return undefined;
  const upper = label.trim().toUpperCase().replace(/-/gu, "_");
  const gguf = GGUF_BITS_PER_WEIGHT[upper];
  if (gguf !== undefined) return gguf;
  const bits = /^(\d{1,2})_?BITS?$/u.exec(upper)?.[1];
  // MLX affine quantization: the stated bits plus a 16-bit scale and bias per 64 values.
  return bits ? Number(bits) + 0.5 : undefined;
}

/** Weights estimated from a parameter count at a number of bits per weight. */
export function estimateWeightsBytes(parameterCount: number | null | undefined, bitsPerWeight: number | undefined): number | undefined {
  const count = positive(parameterCount ?? undefined);
  const bits = positive(bitsPerWeight);
  return count && bits ? Math.round((count * bits) / 8) : undefined;
}

/**
 * KV cache bytes per token assumed for a model whose shape is not known yet, from typical 16-bit
 * grouped-query-attention models of its parameter count (Qwen3, Llama 3, Mistral). Used only for
 * Browse results, and always shown as assumed.
 */
export function assumedKvCacheBytesPerToken(parameterCount: number | null | undefined): number | undefined {
  const count = positive(parameterCount ?? undefined);
  if (!count) return undefined;
  const KIB = 1024;
  if (count <= 2e9) return 112 * KIB;
  if (count <= 10e9) return 144 * KIB;
  if (count <= 20e9) return 160 * KIB;
  if (count <= 40e9) return 256 * KIB;
  return 320 * KIB;
}

/** Size tiers of an estimate, in GB (MTPLX-style); the last tier is open-ended. */
export const MODEL_SIZE_TIERS_GB = [2, 4, 8, 16, 32, 64, 128] as const;

/** The index of the smallest tier that holds `bytes` (the length of the list when larger). */
export function modelSizeTier(bytes: number): number {
  const index = MODEL_SIZE_TIERS_GB.findIndex((tier) => bytes <= tier * GIB);
  return index === -1 ? MODEL_SIZE_TIERS_GB.length : index;
}

export function modelSizeTierLabel(tier: number): string {
  const ceiling = MODEL_SIZE_TIERS_GB[tier];
  return ceiling !== undefined ? `Up to ${ceiling} GB` : `Over ${MODEL_SIZE_TIERS_GB[MODEL_SIZE_TIERS_GB.length - 1]} GB`;
}

/** Memory sizes Apple ships, used to name this Mac's RAM tier. */
const MAC_MEMORY_TIERS_GB = [8, 16, 18, 24, 32, 36, 48, 64, 96, 128, 192, 256, 512] as const;

/** This Mac's RAM tier in GB: the largest shipped size not above its physical memory. */
export function macMemoryTierGB(totalMemoryBytes: number | undefined): number | undefined {
  const total = positive(totalMemoryBytes);
  if (!total) return undefined;
  const gb = total / GIB;
  let tier: number | undefined;
  for (const size of MAC_MEMORY_TIERS_GB) if (size <= gb + 0.5) tier = size;
  return tier ?? Math.max(1, Math.round(gb));
}

/** First Ollama version assumed to pick its default context from GPU memory. */
export const OLLAMA_TIERED_DEFAULT_CONTEXT_MIN_VERSION = "0.13.0";

function compareVersions(left: string, right: string): number | undefined {
  const parse = (value: string) => /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(value.trim())?.slice(1).map((part) => Number(part ?? 0));
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return undefined;
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * Ollama's documented default serving context for a model with no `num_ctx` of its own and no
 * `OLLAMA_CONTEXT_LENGTH` on the server. Current Ollama picks 4K, 32K or 256K from the GPU memory it
 * sees (below 24 GiB, below 48 GiB, otherwise); on Apple silicon that is the GPU's share of unified
 * memory, estimated here as two thirds of physical memory up to 36 GiB and three quarters above.
 * Earlier versions default to 4K. Used only for the fit estimate, never as a configured window.
 */
export function ollamaDefaultContextTokens(input: {
  readonly version?: string;
  readonly totalMemoryBytes?: number;
}): number {
  const total = positive(input.totalMemoryBytes);
  const tiered =
    input.version === undefined ||
    (compareVersions(input.version, OLLAMA_TIERED_DEFAULT_CONTEXT_MIN_VERSION) ?? 0) >= 0;
  if (!tiered || !total) return 4_096;
  const gpuBytes = total * (total <= 36 * GIB ? 2 / 3 : 3 / 4);
  if (gpuBytes < 24 * GIB) return 4_096;
  if (gpuBytes < 48 * GIB) return 32_768;
  return 262_144;
}

// ── Maximum memory for a load (row 2483, specs/orvlet-engine-memory-budget-row2483.md) ──

export const MIN_BUDGET_CONTEXT_TOKENS = 512;

export type MemoryBudgetFit =
  | { ok: true; contextTokens?: number; limitedBy: "budget" | "model" | "unknown-kv"; requiredBytes: number }
  | { ok: false; reason: string; neededBytes: number };

/**
 * The longest context whose estimated memory (weights + KV cache + runtime overhead) stays within `budgetBytes`, rounded
 * down to a multiple of 256 tokens and capped at the model's own window. Refused when even
 * `MIN_BUDGET_CONTEXT_TOKENS` does not fit. Without a known KV shape the context is left as it is and the
 * weights-plus-overhead part is still checked. Pure.
 */
export function fitContextToMemoryBudget(input: {
  budgetBytes: number;
  weightsBytes: number;
  kvCacheBytesPerToken?: number;
  overheadBytes?: number;
  maxContextTokens?: number;
}): MemoryBudgetFit {
  const overhead = input.overheadBytes ?? 0;
  const base = input.weightsBytes + overhead;
  const perToken = positive(input.kvCacheBytesPerToken);
  if (!perToken) {
    return base <= input.budgetBytes
      ? { ok: true, limitedBy: "unknown-kv", requiredBytes: base }
      : { ok: false, neededBytes: base, reason: `Weights and runtime overhead alone need about ${formatMemoryGiB(base)}, more than the ${formatMemoryGiB(input.budgetBytes)} limit.` };
  }
  const room = input.budgetBytes - base;
  const fitting = Math.floor(room / perToken / 256) * 256;
  if (room <= 0 || fitting < MIN_BUDGET_CONTEXT_TOKENS) {
    const needed = base + perToken * MIN_BUDGET_CONTEXT_TOKENS;
    return { ok: false, neededBytes: needed, reason: `A ${MIN_BUDGET_CONTEXT_TOKENS}-token context needs about ${formatMemoryGiB(needed)} (weights, KV cache and runtime overhead), more than the ${formatMemoryGiB(input.budgetBytes)} limit.` };
  }
  const cap = input.maxContextTokens;
  const contextTokens = cap && cap < fitting ? cap : fitting;
  return { ok: true, contextTokens, limitedBy: cap && cap <= fitting ? "model" : "budget", requiredBytes: base + perToken * contextTokens };
}
