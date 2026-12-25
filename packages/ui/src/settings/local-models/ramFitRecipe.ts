import {
  estimateModelFit,
  macMemoryTierGB,
  type ModelFitEstimate,
  type OrvletEngineModel,
} from "@orvlet/shared";
import {
  orvletEnginePresetSchema,
  type OrvletEnginePreset,
} from "@orvlet/shared/orvlet-engine-runtime";
import { libraryFitInput } from "@/settings/model-library/modelLibraryShared.js";

export interface RamFitRecipe {
  readonly preset: OrvletEnginePreset;
  readonly model: OrvletEngineModel;
  readonly fit: ModelFitEstimate;
  readonly ramTierGB: number;
}

/** Installed facts only: largest comfortable weights at a bounded 4K context, not a quality score. */
export function ramFitRecipe(
  models: readonly OrvletEngineModel[],
  memoryTotalBytes: number | undefined,
): RamFitRecipe | undefined {
  if (!memoryTotalBytes || !Number.isFinite(memoryTotalBytes) || memoryTotalBytes <= 0)
    return undefined;
  const ids = new Map<string, number>();
  for (const model of models) ids.set(model.id, (ids.get(model.id) ?? 0) + 1);
  const ramTierGB = macMemoryTierGB(memoryTotalBytes);
  if (ramTierGB === undefined) return undefined;
  const candidates = models.flatMap((model) => {
    if (ids.get(model.id) !== 1 || model.kind !== "chat" || !["mlx", "gguf"].includes(model.format))
      return [];
    if (
      !model.contextTokens ||
      !Number.isSafeInteger(model.contextTokens) ||
      model.contextTokens < 512
    )
      return [];
    const preset = orvletEnginePresetSchema.safeParse({
      model: model.id,
      alias: `ram-fit-${ramTierGB}g`,
      contextTokens: Math.min(4096, model.contextTokens),
      kvBits: 16,
    });
    if (!preset.success) return [];
    const fit = estimateModelFit({
      ...libraryFitInput(model, memoryTotalBytes, preset.data.contextTokens),
      requireKvCacheEstimate: true,
    });
    return fit.level === "fits" ? [{ preset: preset.data, model, fit, ramTierGB }] : [];
  });
  candidates.sort(
    (a, b) => b.model.sizeBytes - a.model.sizeBytes || a.model.id.localeCompare(b.model.id),
  );
  return candidates[0];
}
