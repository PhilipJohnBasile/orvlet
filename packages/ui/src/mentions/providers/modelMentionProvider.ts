// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Mention provider for `@model` per-message overrides in the composer mention panel.

import type { ModelSelectionView } from "@orvlet/services";
import type { MentionItem } from "@/mentions/mentionTypes.js";
import { filterMentionableModels, listMentionableModels } from "@/v4/composer/modelMentionOverride.js";

export const MODEL_MENTION_PREFIX = "model";

export function isModelMentionQuery(query: string): boolean {
  const trimmed = query.trim().toLowerCase();
  return trimmed === "model" || trimmed.startsWith("model ") || trimmed.startsWith("model:");
}

export function extractModelMentionFilter(query: string): string {
  const trimmed = query.trim();
  const match = /^model(?:\s+|:)?([\s\S]*)$/iu.exec(trimmed);
  return match?.[1]?.trim() ?? "";
}

export function buildModelMentionItems(
  view: ModelSelectionView | null | undefined,
  query: string,
): MentionItem[] {
  const models = listMentionableModels(view);
  if (models.length === 0) return [];
  const filter = isModelMentionQuery(query) ? extractModelMentionFilter(query) : query.trim();
  const matches = filterMentionableModels(models, filter);
  return matches.map((entry) => ({
    id: `model-override:${entry.providerId}:${entry.modelId}`,
    category: "context",
    label: `model:${entry.modelLabel}`,
    displayLabel: `${entry.modelLabel}`,
    description: `Use ${entry.providerLabel} for this message`,
    value: `model:${entry.providerId}/${entry.modelId}`,
    markdown: "",
    keywords: ["model", entry.modelLabel, entry.modelId, entry.providerLabel, entry.providerId],
    data: {
      modelOverride: {
        providerId: entry.providerId,
        providerLabel: entry.providerLabel,
        modelId: entry.modelId,
        modelLabel: entry.modelLabel,
      },
    },
  }));
}
