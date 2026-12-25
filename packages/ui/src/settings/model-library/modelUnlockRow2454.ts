/**
 * Browse: which results are quantized and what setting would let one load here (row 2454). Pure; the
 * estimates come from the same `estimateModelFit` as every fit badge.
 */
import {
  assumedKvCacheBytesPerToken,
  estimateModelFit,
  estimateWeightsBytes,
  quantizationBitsPerWeight,
  type OrvletEngineSearchResult,
} from "@orvlet/shared";
import {
  DEFAULT_ESTIMATE_CONTEXT,
  ESTIMATE_CONTEXT_CHOICES,
  fitInput,
  formatTokens,
  searchFitInput,
  servingContext,
  type EstimateContext,
} from "./modelLibraryShared.js";

export interface UnlockSetting {
  /** Plain-English line for the result: what to change to make it fit. */
  readonly label: string;
  /** The Estimate-at context the change means, when it is a context change. */
  readonly context?: number;
  /** The quantization the change means, when it is a smaller one. */
  readonly bits?: number;
}

/** Quantizations a Browse result could be replaced by, smallest last. */
const UNLOCK_QUANTIZATION_BITS: readonly number[] = [8, 6, 5, 4, 3];

/**
 * The smallest setting change that lets `result` fit this Mac's memory (row 2454): a lower context
 * first, then a smaller quantization of the same model. Undefined when it already fits or nothing
 * helps. Pure; uses the same estimate as every fit badge.
 */
export function unlockSetting(
  result: OrvletEngineSearchResult,
  totalMemoryBytes: number | undefined,
  context: EstimateContext = DEFAULT_ESTIMATE_CONTEXT,
): UnlockSetting | undefined {
  if (!totalMemoryBytes) return undefined;
  const fits = (candidate: EstimateContext) => {
    const level = estimateModelFit(searchFitInput(result, totalMemoryBytes, candidate)).level;
    return level === "fits" || level === "tight";
  };
  if (fits(context)) return undefined;
  const lower = ESTIMATE_CONTEXT_CHOICES.filter(
    (choice): choice is number => typeof choice === "number" && (typeof context !== "number" || choice < context),
  ).sort((a, b) => b - a);
  for (const tokens of lower) {
    if (fits(tokens)) {
      return { label: `Set Estimate at to ${formatTokens(tokens)} context`, context: tokens };
    }
  }
  if (result.format !== "gguf" && !result.parameterCount) return undefined;
  const current = quantizationBitsPerWeight(result.quantization);
  const candidates = UNLOCK_QUANTIZATION_BITS.filter((bits) => current === undefined || bits < current);
  for (const bits of candidates) {
    const weights = estimateWeightsBytes(result.parameterCount, bits);
    const perToken = assumedKvCacheBytesPerToken(result.parameterCount);
    const tokens = servingContext(result.format, result.contextTokens, context === "serving" ? DEFAULT_ESTIMATE_CONTEXT : context);
    const level = estimateModelFit(
      fitInput(weights, perToken, perToken ? tokens : undefined, totalMemoryBytes, { weights: true, kvCache: true }),
    ).level;
    if (level === "fits" || level === "tight") {
      return { label: `Use a ${bits}-bit quantization of this model`, bits };
    }
  }
  return undefined;
}

