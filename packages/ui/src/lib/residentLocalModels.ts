// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Pure projection of currently resident local Orvlet Engine models into composer model-picker
 * annotations (specs/model-picker-visibility.md, "Resident local models").
 *
 * Kept outside `packages/ui/src/v4/composer/` so composer UI remains free of provider-template
 * identity branches (specs/multi-ai-chat.md, row 3224).
 */
import {
  ORVLET_ENGINE_TEMPLATE_ID,
  formatModelDisplayName,
  type OrvletEngineSupervisorState,
} from "@orvlet/shared";
import type { ModelSelectionView } from "@orvlet/services";

export interface ResidentLocalModelIndex {
  /** Model ids currently served without reload by the running Orvlet Engine (model id + active preset alias). */
  readonly engineModelIds: ReadonlySet<string>;
  readonly displayName: string;
  readonly adapterId?: string;
  readonly weightsBytes?: number;
}

export interface ResidentModelAnnotation {
  readonly residentLabel: string;
  readonly residentTitle: string;
}

function formatGigabytes(bytes: number | undefined): string | undefined {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return undefined;
  return `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GB`;
}

/** Extracts the resident chat model from Main's cached engine state, or null when none is loaded. */
export function resolveResidentLocalModelIndex(
  engineState: OrvletEngineSupervisorState | null | undefined,
): ResidentLocalModelIndex | null {
  if (!engineState || engineState.process !== "running") return null;
  const model = engineState.status?.model;
  if (!model?.id?.trim()) return null;
  const engineModelIds = new Set<string>([model.id.trim()]);
  if (model.alias?.trim()) {
    engineModelIds.add(model.alias.trim());
  }
  const adapterId = model.adapter?.trim() || undefined;
  return {
    engineModelIds,
    displayName: formatModelDisplayName(model.name?.trim() || model.id),
    ...(adapterId ? { adapterId } : {}),
    ...(typeof model.weightsBytes === "number" && model.weightsBytes > 0
      ? { weightsBytes: model.weightsBytes }
      : {}),
  };
}

/** Item-level resident badge metadata when this provider model is currently loaded in memory. */
export function residentAnnotationForProviderModel(
  provider: { readonly templateId?: string | null } | null | undefined,
  modelId: string,
  index: ResidentLocalModelIndex | null | undefined,
): ResidentModelAnnotation | null {
  if (!provider || !index) return null;
  if (provider.templateId !== ORVLET_ENGINE_TEMPLATE_ID) return null;
  if (!index.engineModelIds.has(modelId)) return null;
  const size = formatGigabytes(index.weightsBytes);
  const details = [
    index.adapterId ? `Loaded in memory with adapter ${index.adapterId}` : "Loaded in memory",
    size,
    "ready with no cold start",
  ].filter(Boolean);
  return {
    residentLabel: "Loaded",
    residentTitle: details.join(" · "),
  };
}

/** Group-level resident badge metadata when any item in the group is currently loaded in memory. */
export function residentGroupAnnotation(
  index: ResidentLocalModelIndex | null | undefined,
  hasResidentItem: boolean,
): ResidentModelAnnotation | null {
  if (!index || !hasResidentItem) return null;
  const adapterSuffix = index.adapterId ? ` (adapter ${index.adapterId})` : "";
  return {
    residentLabel: "Loaded",
    residentTitle: `${index.displayName}${adapterSuffix} is loaded in memory`,
  };
}

/** Convenience lookup for a `(providerId, modelId)` pair (e.g. Recent items in the picker). */
export function residentAnnotationForModel(
  view: Pick<ModelSelectionView, "providers"> | null | undefined,
  providerId: string,
  modelId: string,
  index: ResidentLocalModelIndex | null | undefined,
): ResidentModelAnnotation | null {
  if (!view || !index) return null;
  const provider = view.providers.find((candidate) => candidate.providerId === providerId);
  return residentAnnotationForProviderModel(provider, modelId, index);
}
