// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `@model` composer mention override helpers (specs/composer-and-thread-ergonomics.md).

import type { ModelSelection } from "@orvlet/shared";
import type { ModelSelectionView } from "@orvlet/services";

export interface ComposerModelOverride {
  providerId: string;
  providerLabel: string;
  modelId: string;
  modelLabel: string;
  selection: ModelSelection;
}

/** Enumerate enabled, selectable models from a workspace's ModelSelectionView. */
export function listMentionableModels(
  view: ModelSelectionView | null | undefined,
): ComposerModelOverride[] {
  if (!view) return [];
  const results: ComposerModelOverride[] = [];
  const seen = new Set<string>();

  for (const provider of view.providers) {
    const providerConfig = provider.config as { enabled?: boolean } | undefined;
    if (providerConfig?.enabled === false) continue;
    for (const model of provider.models) {
      const modelConfig = model.config as
        | { enabled?: boolean; displayName?: string; name?: string }
        | undefined;
      if (modelConfig?.enabled === false) continue;
      const key = `${provider.providerId}\u0000${model.modelId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({
        providerId: provider.providerId,
        providerLabel: provider.providerName || provider.providerId,
        modelId: model.modelId,
        modelLabel: modelConfig?.displayName || modelConfig?.name || model.modelId,
        selection: {
          providerId: provider.providerId,
          modelId: model.modelId,
        },
      });
    }
  }
  return results;
}

export function filterMentionableModels(
  models: readonly ComposerModelOverride[],
  query: string,
): ComposerModelOverride[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...models];
  return models.filter((entry) => {
    const haystack = `${entry.modelLabel} ${entry.modelId} ${entry.providerLabel} ${entry.providerId}`.toLowerCase();
    return haystack.includes(normalized);
  });
}

export function applyComposerModelOverride<T extends { modelSelection?: ModelSelection }>(
  submission: T,
  override: ComposerModelOverride | null,
): T {
  if (!override) return submission;
  return {
    ...submission,
    modelSelection: {
      ...submission.modelSelection,
      ...override.selection,
    },
  };
}
