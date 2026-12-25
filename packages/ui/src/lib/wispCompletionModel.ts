import {
  WISP21_PRO_REPOSITORY,
  WISP2_REPOSITORY,
  formatModelDisplayName,
  isNonianScaleEngineModel,
  isNonianScaleModelId,
  isWisp21ModelId,
  modelTrioEngineModelId,
  type OrvletEngineModel,
} from "@orvlet/shared";
import type { IProviderSettingsService } from "@orvlet/services";
import { ensureOrvletEngineProviderModelReady } from "./localModelHandoff.js";

function isWisp21ProModelId(modelId: string): boolean {
  return (
    modelId === WISP21_PRO_REPOSITORY ||
    modelId === modelTrioEngineModelId(WISP21_PRO_REPOSITORY) ||
    /(?:^|[/_-])wisp-2\.1-1\.5b-(?:pro(?:-mlx)?|fim)$/iu.test(modelId)
  );
}

/** Matches strictly the pinned Wisp-2 0.8B MLX release for pinned Wisp-2 0.8B cards and recommendations. */
export function installedWisp2Model(models: readonly OrvletEngineModel[]): OrvletEngineModel | undefined {
  const installedMLX = models.filter((model) => model.kind === "chat" && model.format === "mlx");
  return installedMLX.find((model) => model.id === modelTrioEngineModelId(WISP2_REPOSITORY))
    ?? installedMLX.find((model) => model.repository === WISP2_REPOSITORY || model.id === WISP2_REPOSITORY);
}

/**
 * Returns the preferred installed Nonian / Wisp completion checkpoint: Nonian Scale 1.5B first,
 * then Wisp-2.1 1.5B Pro, then other Wisp-2.1 variants (such as 0.5B Fast), then pinned Wisp-2 0.8B.
 */
export function installedPreferredWispModel(models: readonly OrvletEngineModel[]): OrvletEngineModel | undefined {
  const installedMLX = models.filter((model) => model.kind === "chat" && model.format === "mlx");
  return installedMLX.find((model) => isNonianScaleEngineModel(model))
    ?? installedMLX.find((model) => model.id === modelTrioEngineModelId(WISP21_PRO_REPOSITORY))
    ?? installedMLX.find((model) => model.repository === WISP21_PRO_REPOSITORY || isWisp21ProModelId(model.id))
    ?? installedMLX.find((model) => isWisp21ModelId(model.id))
    ?? installedWisp2Model(installedMLX);
}

/** Alias of `installedPreferredWispModel` kept for callers selecting the best installed Wisp model. */
export function installedWispModel(models: readonly OrvletEngineModel[]): OrvletEngineModel | undefined {
  return installedPreferredWispModel(models);
}

/** Formats a saved completion model ID into a concise, human-readable label for editor status surfaces. */
export function formatWispCompletionLabel(
  modelId: string,
  modelMeta?: { readonly repository?: string | null; readonly path?: string | null },
): string {
  if (isNonianScaleEngineModel({ id: modelId, repository: modelMeta?.repository, path: modelMeta?.path }) || isNonianScaleModelId(modelId)) {
    return "Nonian Scale 1.5B";
  }
  if (modelId === WISP2_REPOSITORY || modelId === modelTrioEngineModelId(WISP2_REPOSITORY)) {
    return "Wisp-2 0.8B";
  }
  if (isWisp21ProModelId(modelId)) {
    return "Wisp-2.1 1.5B Pro";
  }
  if (isWisp21ModelId(modelId)) {
    return /0\.5b-fast/iu.test(modelId) ? "Wisp-2.1 0.5B Fast" : formatModelDisplayName(modelId);
  }
  return formatModelDisplayName(modelId);
}

export async function resolveInstalledWisp(service: IProviderSettingsService, installed: OrvletEngineModel) {
  const { providerId, modelId } = await ensureOrvletEngineProviderModelReady({
    service, modelId: installed.id, engineModel: installed,
  });
  return { providerId, modelId };
}
