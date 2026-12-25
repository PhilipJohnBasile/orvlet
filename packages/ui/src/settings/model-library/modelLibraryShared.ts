/* eslint-disable max-lines -- Existing file is slightly over the 400-line guidance; splitting it is a separate refactor. */
/**
 * Pure helpers for Settings → Model library (specs/orvlet-engine.md, "Model library, Browse and
 * Downloads"): fit inputs, filters, labels and which actions a model offers. No I/O.
 */
import {
  assumedKvCacheBytesPerToken,
  DEFAULT_GGUF_QUANTIZATION,
  estimateModelFit,
  estimateWeightsBytes,
  kvCacheBytesPerToken,
  modelSizeTier,
  ORVLET_ENGINE_OVERHEAD_BYTES,
  quantizationBitsPerWeight,
  type ModelFitEstimate,
  type ModelFitInput,
  type OrvletEngineDownload,
  type OrvletEngineGgufVariant,
  type OrvletEngineLicense,
  type OrvletEngineModel,
  type OrvletEngineModelDetails,
  type OrvletEngineSearchResult,
} from "@orvlet/shared";

/** llama.cpp allocates a GGUF's whole context, so the engine serves at most 32K unless asked. */
const GGUF_SERVING_CONTEXT = 32_768;

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "Unknown size";
  if (bytes === 0) return "0 B";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function formatTokens(tokens: number | null | undefined): string {
  if (!tokens) return "—";
  return tokens >= 1024 ? `${Math.round(tokens / 1024)}K` : String(tokens);
}

export function formatCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

/**
 * The context a memory estimate assumes (Model library → Estimate at): `serving` is the context the
 * engine serves by default (the trained window; GGUF at most 32K), `full` the trained window, or a
 * number of tokens capped at the trained window.
 */
export type EstimateContext = "serving" | "full" | number;

/** The choices Estimate at offers, and the default (32K, typical for an agent conversation). */
export const ESTIMATE_CONTEXT_CHOICES: readonly EstimateContext[] = [4_096, 8_192, 32_768, 131_072, "full"];
export const DEFAULT_ESTIMATE_CONTEXT: EstimateContext = 32_768;

export function estimateContextLabel(choice: EstimateContext): string {
  if (choice === "full") return "Full context";
  if (choice === "serving") return "Serving context";
  return `${formatTokens(choice)} context`;
}

export function servingContext(
  format: string,
  trained: number | null | undefined,
  choice: EstimateContext = "serving",
): number | undefined {
  if (typeof choice === "number") return trained ? Math.min(trained, choice) : choice;
  if (!trained) return undefined;
  if (choice === "full") return trained;
  return format === "gguf" ? Math.min(trained, GGUF_SERVING_CONTEXT) : trained;
}

function kvPerToken(shape: {
  readonly kvBytesPerToken?: number | null;
  readonly layers?: number | null;
  readonly kvHeads?: number | null;
  readonly headSize?: number | null;
}): number | undefined {
  if (shape.kvBytesPerToken) return shape.kvBytesPerToken;
  return kvCacheBytesPerToken({
    ...(shape.layers ? { layers: shape.layers } : {}),
    ...(shape.kvHeads ? { kvHeads: shape.kvHeads } : {}),
    ...(shape.headSize ? { keyLength: shape.headSize } : {}),
  });
}

export function fitInput(
  weightsBytes: number | null | undefined,
  perToken: number | undefined,
  contextTokens: number | undefined,
  totalMemoryBytes: number | undefined,
  assumed: { weights?: boolean; kvCache?: boolean } = {},
): ModelFitInput {
  return {
    ...(weightsBytes ? { weightsBytes } : {}),
    ...(perToken ? { kvCacheBytesPerToken: perToken } : {}),
    ...(contextTokens ? { contextTokens } : {}),
    ...(totalMemoryBytes ? { totalMemoryBytes } : {}),
    overheadBytes: ORVLET_ENGINE_OVERHEAD_BYTES,
    ...(assumed.weights && weightsBytes ? { weightsAssumed: true } : {}),
    ...(assumed.kvCache && perToken ? { kvCacheAssumed: true } : {}),
  };
}

/**
 * The engine loader family of a catalog format. The engine lists a full-precision MLX folder as
 * "safetensors" and a quantized one as "mlx" (ModelDiscovery.folderEntry); both load with MLX.
 */
export function engineFormatFamily(format: string): "mlx" | "gguf" | undefined {
  if (format === "mlx" || format === "safetensors") return "mlx";
  return format === "gguf" ? "gguf" : undefined;
}

/**
 * A Library model's estimate for the Orvlet Engine: size on disk plus a 16-bit KV cache for the
 * chosen context (by default the one the engine serves) plus the engine's overhead.
 */
export function libraryFitInput(
  model: OrvletEngineModel,
  totalMemoryBytes: number | undefined,
  context: EstimateContext = "serving",
  /** The key/value cache precision of the load (Load options); GGUF models always use 16 bits. */
  kvBits: 4 | 8 | 16 = 16,
  /**
   * Weight precision at load (specs/orvlet-engine-in-situ-quantization-row-1207.md); the caller
   * passes 8 or 4 only for a full-precision MLX text model.
   */
  weightBits: 4 | 8 | 16 = 16,
): ModelFitInput {
  const mlx = engineFormatFamily(model.format) === "mlx";
  const bits = mlx ? kvBits : 16;
  const perToken = kvPerToken(model);
  const quantizedWeights = mlx && weightBits !== 16 && model.sizeBytes > 0;
  // Affine quantization with groups of 64 stores a 16-bit scale and bias per group: half a bit per weight.
  const weightsBytes = quantizedWeights
    ? Math.round((model.sizeBytes * (weightBits + 0.5)) / 16)
    : model.sizeBytes > 0 ? model.sizeBytes : undefined;
  const input = fitInput(
    weightsBytes,
    perToken ? Math.round((perToken * bits) / 16) : undefined,
    servingContext(model.format, model.contextTokens, context),
    totalMemoryBytes,
  );
  const withWeights = quantizedWeights
    ? {
        ...input,
        weightsNote: `estimate for ${weightBits}-bit weights quantized at load; loading reads one layer at a time`,
      }
    : input;
  return bits === 16 ? withWeights : { ...withWeights, contextNote: `${bits}-bit KV cache` };
}

/** The contexts Memory by context offers: 4K to 128K and the full trained window, above it left out. */
export const HEADROOM_CONTEXT_STOPS: readonly number[] = [4_096, 8_192, 16_384, 32_768, 65_536, 131_072];

export interface HeadroomStop {
  readonly contextTokens: number;
  /** The full trained window (the last stop). */
  readonly full: boolean;
  readonly estimate: ModelFitEstimate;
  /** This Mac's memory left for everything else; negative when the estimate exceeds it. */
  readonly headroomBytes?: number;
}

/** Memory by context (specs/orvlet-engine.md, "Memory estimate"): one estimate per context stop. Pure. */
export function headroomStops(
  model: OrvletEngineModel,
  totalMemoryBytes: number | undefined,
  kvBits: 4 | 8 | 16 = 16,
): HeadroomStop[] {
  const trained = model.contextTokens ?? undefined;
  const contexts = [
    ...HEADROOM_CONTEXT_STOPS.filter((tokens) => trained === undefined || tokens < trained),
    ...(trained ? [trained] : []),
  ];
  return contexts.map((contextTokens) => {
    const estimate = estimateModelFit(libraryFitInput(model, totalMemoryBytes, contextTokens, kvBits));
    return {
      contextTokens,
      full: contextTokens === trained,
      estimate,
      ...(estimate.requiredBytes !== undefined && totalMemoryBytes ? { headroomBytes: totalMemoryBytes - estimate.requiredBytes } : {}),
    };
  });
}

/**
 * A Browse result's estimate. MLX weights come from the listing (parameter count and stated bits);
 * a GGUF result's weights are assumed at its tagged quantization (Q4_K_M when untagged), and its KV
 * cache from typical models of its parameter count, until Details reads the files and the shape.
 */
export function searchFitInput(
  result: OrvletEngineSearchResult,
  totalMemoryBytes: number | undefined,
  context: EstimateContext = DEFAULT_ESTIMATE_CONTEXT,
): ModelFitInput {
  const assumedWeights =
    result.weightBytes || result.format !== "gguf"
      ? undefined
      : estimateWeightsBytes(
          result.parameterCount,
          quantizationBitsPerWeight(result.quantization) ?? quantizationBitsPerWeight(DEFAULT_GGUF_QUANTIZATION),
        );
  const perToken = assumedKvCacheBytesPerToken(result.parameterCount);
  const contextTokens = servingContext(result.format, result.contextTokens, context === "serving" ? DEFAULT_ESTIMATE_CONTEXT : context);
  return {
    ...fitInput(result.weightBytes ?? assumedWeights, perToken, perToken ? contextTokens : undefined, totalMemoryBytes, {
      weights: assumedWeights !== undefined,
      kvCache: true,
    }),
    requireKvCacheEstimate: true,
  };
}

export function detailsFitInput(
  details: OrvletEngineModelDetails,
  variant: OrvletEngineGgufVariant | undefined,
  totalMemoryBytes: number | undefined,
  context: EstimateContext = "serving",
): ModelFitInput {
  const weights = details.format === "gguf" ? variant?.totalBytes : (details.weightBytes ?? details.totalBytes);
  return fitInput(
    weights,
    kvPerToken(details.shape ?? {}),
    servingContext(details.format, details.contextTokens, context),
    totalMemoryBytes,
  );
}

/**
 * Browse → Recommended for this Mac: results with an available selected-context KV estimate that fit
 * comfortably, the largest memory tier first, then the most downloaded within each tier. Browse's
 * default filters keep this list to quantized models (row 2454, `quantizedOnly`).
 */
export function recommendSearchResults(
  results: readonly OrvletEngineSearchResult[],
  totalMemoryBytes: number | undefined,
  context: EstimateContext = DEFAULT_ESTIMATE_CONTEXT,
): OrvletEngineSearchResult[] {
  const scored = results
    .map((result) => ({ result, estimate: estimateModelFit(searchFitInput(result, totalMemoryBytes, context)) }))
    .filter((entry): entry is { result: OrvletEngineSearchResult; estimate: ModelFitEstimate & { requiredBytes: number; kvCacheBytes: number } } =>
      entry.estimate.level === "fits" && entry.estimate.requiredBytes !== undefined && entry.estimate.kvCacheBytes !== undefined,
    );
  return scored
    .sort(
      (a, b) =>
        modelSizeTier(b.estimate.requiredBytes) - modelSizeTier(a.estimate.requiredBytes) ||
        b.result.downloads - a.result.downloads,
    )
    .map((entry) => entry.result);
}

/**
 * The estimate row's text: "Weights 4.3 GB + KV cache 4.5 GB at 32K + overhead 3.0 GB ≈ 11.8 GB (9% of
 * 128 GB)". Parts assumed from typical models say so. Undefined when there is no estimate.
 */
export function estimateRowText(estimate: ModelFitEstimate, fit: ModelFitInput): string | undefined {
  const required = estimate.requiredBytes;
  if (required === undefined) return undefined;
  const share = estimate.share !== undefined ? ` (${Math.round(estimate.share * 100)}% of ${formatBytes(fit.totalMemoryBytes)})` : "";
  if (estimate.weightsBytes === undefined) return `${formatBytes(required)} while loaded${share}`;
  const parts = [`Weights ${fit.weightsAssumed ? "about " : ""}${formatBytes(estimate.weightsBytes)}${fit.weightsAssumed ? " (assumed)" : ""}`];
  if (estimate.kvCacheBytes !== undefined) {
    parts.push(
      `KV cache ${formatBytes(estimate.kvCacheBytes)} at ${formatTokens(estimate.contextTokens)}${fit.kvCacheAssumed ? " (assumed)" : ""}`,
    );
  } else {
    parts.push("KV cache unknown");
  }
  if (estimate.overheadBytes !== undefined) parts.push(`overhead ${formatBytes(estimate.overheadBytes)}`);
  return `${parts.join(" + ")} ≈ ${formatBytes(required)}${share}`;
}

export type SizeFilter = "any" | "2" | "8" | "32";

/**
 * A Browse result stored below 16 bits per weight (row 2454): an MLX folder tagged with bits, or a
 * GGUF file, whose untagged estimate assumes Q4_K_M like the rest of Browse.
 */
export function isQuantizedSearchResult(result: OrvletEngineSearchResult): boolean {
  const bits =
    result.format === "gguf"
      ? quantizationBitsPerWeight(result.quantization ?? DEFAULT_GGUF_QUANTIZATION)
      : quantizationBitsPerWeight(result.quantization);
  return bits !== undefined && bits < 16;
}

/** One setting change that would let a Browse result load here (row 2454). */
export interface SearchFilters {
  readonly size: SizeFilter;
  /** Keep only results that fit (or fit tightly) this Mac's memory. */
  readonly fitsOnly: boolean;
  /** Recommended for this Mac: only comfortable fits, sorted by size tier (`recommendSearchResults`). */
  readonly recommended?: boolean;
  /** Keep only models stored below 16 bits per weight (row 2454). */
  readonly quantizedOnly?: boolean;
  /** The context the estimate assumes (Estimate at). */
  readonly context?: EstimateContext;
}

/**
 * Filters one page of search results on this Mac. A result whose selected source did not report its
 * size is dropped by a size filter, since nothing about it can be promised.
 */
export function filterSearchResults(
  results: readonly OrvletEngineSearchResult[],
  filters: SearchFilters,
  totalMemoryBytes: number | undefined,
): OrvletEngineSearchResult[] {
  const limit = filters.size === "any" ? undefined : Number(filters.size) * 1024 ** 3;
  const context = filters.context ?? DEFAULT_ESTIMATE_CONTEXT;
  const kept = results.filter((result) => {
    if (limit !== undefined) {
      const weights = searchFitInput(result, totalMemoryBytes, context).weightsBytes;
      if (!(weights && weights <= limit)) return false;
    }
    if (filters.quantizedOnly && !isQuantizedSearchResult(result)) return false;
    if (filters.fitsOnly) {
      const level = estimateModelFit(searchFitInput(result, totalMemoryBytes, context)).level;
      if (level !== "fits" && level !== "tight") return false;
    }
    return true;
  });
  return filters.recommended ? recommendSearchResults(kept, totalMemoryBytes, context) : kept;
}

export function sourceLabel(source: string): string {
  switch (source) {
    case "orvlet":
      return "Orvlet";
    case "huggingface":
      return "Hugging Face cache";
    case "library":
      return "Library folder";
    case "lmstudio":
      return "LM Studio";
    case "ollama":
      return "Ollama";
    default:
      return source;
  }
}

export function formatLabel(format: string): string {
  if (format === "diffusers") return "Diffusers";
  return format === "gguf" ? "GGUF" : format === "mlx" ? "MLX" : format === "safetensors" ? "Safetensors" : format;
}

export function licenseLabel(license: OrvletEngineLicense | null | undefined): string {
  if (!license) return "License not stated";
  return license.name ?? license.id ?? "License not stated";
}

export type LicenseTone = "green" | "amber" | "red" | "subtle";

export function licenseTone(license: OrvletEngineLicense | null | undefined): LicenseTone {
  switch (license?.category) {
    case "permissive":
    case "copyleft":
      return "green";
    case "restrictive":
      return "amber";
    case "non-commercial":
      return "red";
    default:
      return "subtle";
  }
}

const CAPABILITY_LABELS: Record<string, string> = {
  text: "Text",
  tools: "Tools",
  reasoning: "Reasoning",
  vision: "Vision",
  embedding: "Embeddings",
  image: "Image generation",
  "image-control": "ControlNet",
  "image-control-canny": "Canny edges",
  "image-control-lineart": "Line art",
  "image-control-depth": "Depth map",
  "image-control-pose": "Pose skeleton",
};

export function capabilityLabels(capabilities: readonly string[] | null | undefined): string[] {
  return (capabilities ?? []).map((capability) => CAPABILITY_LABELS[capability] ?? capability);
}

export interface LibraryActions {
  /** Load in Engine (chat models the engine can serve). */
  readonly canLoad: boolean;
  /** Delete: Orvlet's own folder only. */
  readonly canDelete: boolean;
  /** The app whose folder holds it, offered as "Open <app>" instead of Delete. */
  readonly ownerApp?: { readonly templateId: string; readonly name: string };
  /** How to remove it when Orvlet does not. */
  readonly removalHint?: string;
}

/** Which actions a Library row offers. Orvlet never deletes another app's cache. */
export function libraryActions(model: OrvletEngineModel): LibraryActions {
  const canLoad = model.kind === "chat";
  switch (model.source) {
    case "orvlet":
      return { canLoad, canDelete: model.deletable === true };
    case "library":
      return { canLoad, canDelete: false, removalHint: "Read-only Library folder. Remove its registration in Library folders; files remain on disk." };
    case "lmstudio":
      return {
        canLoad,
        canDelete: false,
        ownerApp: { templateId: "lm-studio", name: "LM Studio" },
        removalHint: "Stored by LM Studio. Remove it in LM Studio's My Models.",
      };
    case "ollama":
      return {
        canLoad,
        canDelete: false,
        ownerApp: { templateId: "ollama", name: "Ollama" },
        removalHint: `Stored by Ollama. Remove it with \`ollama rm ${model.name}\`.`,
      };
    case "huggingface":
      return {
        canLoad,
        canDelete: false,
        removalHint: "Stored in the Hugging Face cache. Remove it with `hf cache delete`.",
      };
    default:
      return { canLoad, canDelete: false };
  }
}

/** Whether Browse should show a result as already downloaded (Library has the repository). */
export function libraryHasRepository(
  models: readonly OrvletEngineModel[],
  repository: string,
  source: OrvletEngineSearchResult["source"] = "huggingface",
): boolean {
  const folder = source === "modelscope" ? `modelscope--${repository.replace("/", "--")}` : repository.replace("/", "--");
  if (source === "modelscope") {
    return models.some(
      (model) =>
        model.id === `orvlet/${folder}` ||
        model.id.startsWith(`orvlet/${folder}--`) ||
        model.id.startsWith(`orvlet/${folder}/`),
    );
  }
  return models.some(
    (model) =>
      model.repository === repository ||
      model.id === repository ||
      model.id.startsWith(`${repository}/`) ||
      model.id === `lmstudio/${repository}` ||
      model.id.startsWith(`lmstudio/${repository}/`) ||
      model.id === `orvlet/${folder}` ||
      model.id.startsWith(`orvlet/${folder}--`) ||
      model.id.startsWith(`orvlet/${folder}/`),
  );
}

export function downloadPhaseLabel(download: OrvletEngineDownload): string {
  switch (download.phase) {
    case "queued":
      return "Queued";
    case "downloading":
      return "Downloading";
    case "verifying":
      return "Verifying checksum";
    case "paused":
      return "Paused";
    case "completed":
      return "Downloaded";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
  }
}

/** "123 MB of 335 MB (37%) · 12.4 MB/s". */
export function downloadProgressText(download: OrvletEngineDownload): string {
  const total = download.totalBytes;
  const received = Math.min(download.receivedBytes, total);
  const percent = total > 0 ? Math.floor((received / total) * 100) : 0;
  const rate =
    download.phase === "downloading" && download.bytesPerSecond && download.bytesPerSecond > 0
      ? ` · ${formatBytes(download.bytesPerSecond)}/s`
      : "";
  const reused = download.reusedBytes > 0 ? ` · ${formatBytes(download.reusedBytes)} reused from another cache` : "";
  return `${formatBytes(received)} of ${formatBytes(total)} (${percent}%)${rate}${reused}`;
}

export function downloadPercent(download: OrvletEngineDownload): number {
  return download.totalBytes > 0 ? Math.min(100, (download.receivedBytes / download.totalBytes) * 100) : 0;
}
