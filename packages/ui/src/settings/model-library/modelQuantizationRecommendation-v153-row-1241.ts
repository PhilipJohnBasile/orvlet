import {
  assumedKvCacheBytesPerToken,
  quantizationBitsPerWeight,
  estimateModelFit,
  type OrvletEngineGgufVariant,
  type OrvletEngineModel,
  type OrvletEngineModelDetails,
  type OrvletEngineSupervisorState,
  type ModelFitEstimate,
  type ModelFitLevel,
} from "@orvlet/shared";

import { detailsFitInput, libraryFitInput, type EstimateContext } from "./modelLibraryShared.js";

const GIB = 1024 ** 3;

export type EngineThermalState = 0 | 1 | 2 | 3;
export type RecommendedQuantizationBits = 3 | 4 | 5 | 6;

export interface MacQuantizationProfile {
  readonly totalMemoryBytes?: number;
  /** Total logical CPU cores reported by this Mac's local operating system. */
  readonly logicalCoreCount?: number;
  /** Current Orvlet Engine thermal reading: 0 nominal, 1 fair, 2 serious, 3 critical. */
  readonly thermalState?: number;
}

export interface QuantizationTarget {
  readonly bits: RecommendedQuantizationBits;
  readonly gguf: "Q3_K_M" | "Q4_K_M" | "Q5_K_M" | "Q6_K";
  readonly mlx: "3-bit" | "4-bit" | "5-bit" | "6-bit";
  readonly explanation: string;
}

export interface GgufQuantizationCandidate {
  readonly name: string;
  readonly quantization?: string | null;
  readonly fitLevel: ModelFitLevel;
  readonly available: boolean;
  /** Download size; ties between equal quantizations prefer the smaller download. */
  readonly totalBytes?: number;
}

/** An MLX-style affine bit label (`4-bit`, `8bit`): bit-width evidence for MLX only. */
const AFFINE_BITS_LABEL = /^(\d{1,2})[-_]?bits?$/iu;

/** The thermal reading the advice may use: only a running Engine's validated status. */
export function engineThermalState(engine: OrvletEngineSupervisorState | undefined): number | undefined {
  return engine?.process === "running" ? engine.status?.conditions.thermalState : undefined;
}

/**
 * A documented hardware rule, not an optimality or benchmark claim. The memory/core thresholds
 * avoid choosing larger weights on constrained Macs; live thermal pressure lowers the target.
 */
export function recommendQuantizationTarget(
  profile: MacQuantizationProfile,
): QuantizationTarget | undefined {
  const memory = profile.totalMemoryBytes;
  const cores = profile.logicalCoreCount;
  const thermal = profile.thermalState;
  if (
    memory === undefined ||
    !Number.isFinite(memory) ||
    memory <= 0 ||
    cores === undefined ||
    !Number.isInteger(cores) ||
    cores <= 0 ||
    thermal === undefined ||
    ![0, 1, 2, 3].includes(thermal)
  ) {
    return undefined;
  }

  const bits: RecommendedQuantizationBits =
    thermal === 3
      ? 3
      : thermal === 2 || memory < 16 * GIB || cores <= 4
        ? 4
        : thermal === 1 || memory < 32 * GIB || cores <= 8
          ? 5
          : 6;
  const gguf = bits === 3 ? "Q3_K_M" : bits === 4 ? "Q4_K_M" : bits === 5 ? "Q5_K_M" : "Q6_K";
  const thermalLabel = ["nominal", "fair", "serious", "critical"][thermal]!;
  return {
    bits,
    gguf,
    mlx: `${bits}-bit` as QuantizationTarget["mlx"],
    explanation:
      `Based on ${Math.round(memory / GIB)} GB of unified memory, ${cores} logical cores, and ${thermalLabel} ` +
      "thermal state. This is a rule-based estimate, not a model benchmark.",
  };
}

/**
 * Pick the highest recognized GGUF quant at or below the hardware target that the caller's shared
 * fit estimator marks as comfortable. The caller still owns selection and explicit download.
 */
export function recommendAvailableGgufVariant<T extends GgufQuantizationCandidate>(
  candidates: readonly T[],
  profile: MacQuantizationProfile,
): T | undefined {
  const target = recommendQuantizationTarget(profile);
  if (!target) return undefined;
  const targetBits = quantizationBitsPerWeight(target.gguf);
  if (targetBits === undefined) return undefined;
  const size = (candidate: T) =>
    candidate.totalBytes !== undefined && Number.isFinite(candidate.totalBytes) && candidate.totalBytes > 0
      ? candidate.totalBytes
      : Number.POSITIVE_INFINITY;
  return candidates
    .filter((candidate) => {
      if (!candidate.available || candidate.fitLevel !== "fits") return false;
      // Only recognized GGUF types qualify; an MLX-style bit label is not GGUF evidence.
      if (AFFINE_BITS_LABEL.test(candidate.quantization?.trim() ?? "")) return false;
      const bits = quantizationBitsPerWeight(candidate.quantization);
      return bits !== undefined && bits <= targetBits;
    })
    .sort((left, right) => {
      const leftBits = quantizationBitsPerWeight(left.quantization) ?? 0;
      const rightBits = quantizationBitsPerWeight(right.quantization) ?? 0;
      return rightBits - leftBits || size(left) - size(right) || left.name.localeCompare(right.name);
    })[0];
}

export interface DetailsQuantizationRecommendation {
  readonly target: QuantizationTarget;
  /** GGUF only: the recommended variant among the repository's available variants. */
  readonly variant?: OrvletEngineGgufVariant;
  /** GGUF only: the repository listed no layer shape, so the KV cache is assumed from its parameter count. */
  readonly kvCacheAssumed?: boolean;
}

/**
 * Browse → Details: the hardware target and, for GGUF, the recommended variant at the selected
 * context (its exact size plus the model's KV cache shape). Read-only; selection and the explicit
 * download stay with the dialog and the user.
 */
export function recommendDetailsQuantization(
  details: OrvletEngineModelDetails,
  profile: MacQuantizationProfile,
  context: EstimateContext,
  /** The Browse result's parameter count; used only when the repository reports no layer shape. */
  parameterCount?: number | null,
): DetailsQuantizationRecommendation | undefined {
  const target = recommendQuantizationTarget(profile);
  if (!target) return undefined;
  if (details.format !== "gguf" || details.unavailableReason) return { target };
  let kvCacheAssumed = false;
  const fitFor = (entry: OrvletEngineGgufVariant) => {
    const input = detailsFitInput(details, entry, profile.totalMemoryBytes, context);
    const assumed = input.kvCacheBytesPerToken ? undefined : assumedKvCacheBytesPerToken(parameterCount);
    if (assumed && input.contextTokens) {
      kvCacheAssumed = true;
      return estimateModelFit({ ...input, kvCacheBytesPerToken: assumed, kvCacheAssumed: true, requireKvCacheEstimate: true });
    }
    return estimateModelFit({ ...input, requireKvCacheEstimate: true });
  };
  const chosen = recommendAvailableGgufVariant(
    details.variants.map((entry) => ({
      entry,
      name: entry.name,
      quantization: entry.quantization,
      totalBytes: entry.totalBytes,
      available: !entry.unavailableReason,
      fitLevel: fitFor(entry).level,
    })),
    profile,
  );
  return {
    target,
    ...(chosen ? { variant: chosen.entry } : {}),
    ...(kvCacheAssumed ? { kvCacheAssumed } : {}),
  };
}

/** Read-only installed projection; fit must include the selected-context KV cache. */
export function recommendInstalledQuantizations(
  models: readonly OrvletEngineModel[],
  profile: MacQuantizationProfile,
  context: EstimateContext,
): readonly { model: OrvletEngineModel; fit: ModelFitEstimate }[] {
  const target = recommendQuantizationTarget(profile);
  if (!target) return [];
  return (["mlx", "gguf"] as const).flatMap((format) => {
    const targetBits = quantizationBitsPerWeight(target[format])!;
    const candidates = models.flatMap((model) => {
      if (model.kind !== "chat" || model.format !== format) return [];
      const label = model.quantization?.trim();
      // Cross-format quantization labels are not bit-width evidence.
      const affineBits = label ? AFFINE_BITS_LABEL.exec(label)?.[1] : undefined;
      if (!label || (format === "mlx") !== (affineBits !== undefined)) return [];
      if (affineBits !== undefined && Number(affineBits) < 1) return [];
      const bits = quantizationBitsPerWeight(label);
      if (bits === undefined || bits <= 0 || bits > targetBits) return [];
      const fit = estimateModelFit({
        ...libraryFitInput(model, profile.totalMemoryBytes, context),
        requireKvCacheEstimate: true,
      });
      return fit.level === "fits" ? [{ model, fit, bits }] : [];
    });
    candidates.sort((a, b) => b.bits - a.bits || a.model.id.localeCompare(b.model.id));
    const first = candidates[0];
    return first ? [{ model: first.model, fit: first.fit }] : [];
  });
}
