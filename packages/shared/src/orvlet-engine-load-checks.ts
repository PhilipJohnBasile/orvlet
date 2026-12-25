/**
 * Load settings checks shared by the load-options and preset schemas: load-time weight quantization
 * (specs/orvlet-engine-in-situ-quantization-row-1207.md) and the paged key/value cache
 * (specs/orvlet-engine-paged-kv-row-1121.md).
 */
import { z } from "zod";

/**
 * Weight precision at load (specs/orvlet-engine-in-situ-quantization-row-1207.md): 16 keeps the
 * checkpoint's precision; 8 or 4 quantizes a full-precision MLX text model while it loads.
 */
export const orvletEngineWeightBitsSchema = z.union([z.literal(16), z.literal(8), z.literal(4)]);
export type OrvletEngineWeightBits = z.infer<typeof orvletEngineWeightBitsSchema>;

/** Why a load-time weight quantization choice cannot load with the other settings it is saved with. */
export function weightBitsIssues(value: {
  weightBits?: OrvletEngineWeightBits; adapter?: string; adapters?: readonly unknown[];
  draftModel?: string; mtpDepth?: number;
}): string[] {
  if (value.weightBits === undefined || value.weightBits === 16) return [];
  return value.adapter || value.adapters?.length || value.draftModel || value.mtpDepth !== undefined
    ? ["Load-time weight quantization cannot be combined with adapters, a draft model or native MTP."]
    : [];
}

/**
 * Why load settings cannot use the paged key/value cache, or undefined when they can. Mirrors the
 * engine's own refusal (specs/orvlet-engine-paged-kv-row-1121.md); the engine stays authoritative.
 */
export function orvletEnginePagedKVCacheProblem(options: {
  readonly kvBits?: number;
  readonly kvCacheMode?: string;
  readonly mtpDepth?: number;
  readonly parallel?: number;
  readonly adapter?: string;
  readonly adapters?: readonly unknown[];
  readonly selfSpeculation?: string;
  readonly contextShift?: boolean;
  readonly weightBits?: number;
}): string | undefined {
  if (options.kvBits !== undefined && options.kvBits !== 16) return "The paged KV cache needs the 16-bit cache.";
  if (options.kvCacheMode) return "The paged KV cache cannot be combined with TurboQuant.";
  if (options.mtpDepth !== undefined) return "The paged KV cache cannot be combined with native MTP.";
  if ((options.parallel ?? 1) > 1) return "The paged KV cache serves one request at a time.";
  if (options.adapter || (options.adapters?.length ?? 0) > 0) return "The paged KV cache is not qualified with trained adapters.";
  if (options.selfSpeculation) return "The paged KV cache applies to MLX models, not GGUF self-speculation.";
  if (options.contextShift) return "The paged KV cache applies to MLX models; context shift is a GGUF setting.";
  // Load-time weight quantization (row 1207) is not qualified with the paged cache; the engine refuses both together.
  if (options.weightBits !== undefined && options.weightBits !== 16)
    return "The paged KV cache cannot be combined with load-time weight quantization.";
  return undefined;
}
