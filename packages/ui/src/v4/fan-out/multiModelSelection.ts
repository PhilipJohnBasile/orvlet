import {
  type ModelSelection,
  type TaskFanOutRequest,
  type TaskFanOutAttachment,
  type TaskFanOutEntryRequest,
  type TaskFanOutMode,
} from "@orvlet/shared";
import type { ModelSelectionView } from "@orvlet/services";
import { completeNewModelSelection, validateModelSelectionOptions } from "@orvlet/provider";
import { parseModelPickerValue } from "@/lib/orvletSessionProjection.js";

/** Row 3141: Shift-click selection for the new-task model picker. */

export function multiModelSelectionKey(
  workspacePath: string,
  workspaceIdentity?: string,
): string {
  return workspaceIdentity?.trim() || workspacePath;
}

/**
 * Applies one picker gesture. A plain click returns an empty selection (single-model behavior is
 * unchanged). Shift-click seeds the current model on the first toggle and then adds or removes.
 */
export function nextMultiModelSelection(params: {
  selected: readonly string[];
  currentModelValue: string;
  clickedValue: string;
  shift: boolean;
}): string[] {
  const clicked = params.clickedValue.trim();
  if (!params.shift) return [];
  if (!clicked) return [...params.selected];
  if (params.selected.includes(clicked)) {
    const remaining = params.selected.filter((value) => value !== clicked);
    return remaining.length >= 2 ? remaining : [];
  }
  const seeded =
    params.selected.length === 0
      ? [...new Set([...(params.currentModelValue.trim() && params.currentModelValue.trim() !== clicked ? [params.currentModelValue.trim()] : []), clicked])]
      : [...new Set([...params.selected, clicked])];
  const next = seeded;
  return next.length >= 2 ? next : [];
}

/** The models Send fans out to; fewer than two selected models keep the ordinary send path. */
export function selectedModelsForSend(selected: readonly string[]): string[] {
  return selected.length >= 2 ? [...selected] : [];
}

function stableHash(text: string): string {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Stable per model in a batch, so a retry reuses the Host's entry instead of creating another. */
export function fanOutEntryId(providerId: string, modelId: string): string {
  return `m-${stableHash(`${providerId}/${modelId}`)}`;
}

export interface UnavailableFanOutModel {
  value: string;
  providerId?: string;
  modelId?: string;
  reason: string;
}

export interface FanOutModelEntries {
  entries: TaskFanOutEntryRequest[];
  selections: ModelSelection[];
  unavailable: UnavailableFanOutModel[];
}

/** Everything Send freezes once; the dialog and a retry use exactly this snapshot. */
export interface FanOutDraftSnapshot {
  remoteSessionId?: string;
  agentProfile?: string;
  permissionProfile?: TaskFanOutRequest["permissionProfile"];
  toolDenylist?: string[];
  batchId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  prompt: string;
  title?: string;
  mode: TaskFanOutMode;
  attachments: TaskFanOutAttachment[];
  entries: TaskFanOutEntryRequest[];
  unavailable: UnavailableFanOutModel[];
  createdAt: number;
}

export function createFanOutBatchId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `fan-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** Completes every selected picker value into the model binding each task is created with. */
export function buildFanOutModelEntries(
  view: ModelSelectionView | null,
  values: readonly string[],
): FanOutModelEntries {
  const entries: TaskFanOutEntryRequest[] = [];
  const selections: ModelSelection[] = [];
  const unavailable: UnavailableFanOutModel[] = [];
  const seen = new Set<string>();
  if (!view) {
    return {
      entries,
      selections,
      unavailable: values.map((value) => ({ value, reason: "The model list is not ready yet." })),
    };
  }
  for (const value of values) {
    let parsed: ModelSelection;
    try {
      parsed = parseModelPickerValue(value);
    } catch {
      unavailable.push({ value, reason: "This model choice is not valid." });
      continue;
    }
    const modelKey = `${parsed.providerId}/${parsed.modelId}`;
    if (seen.has(modelKey)) continue;
    seen.add(modelKey);
    const provider = view.providers.find((candidate) => candidate.providerId === parsed.providerId);
    if (!provider) {
      unavailable.push({
        value,
        providerId: parsed.providerId,
        modelId: parsed.modelId,
        reason: "The provider is not available.",
      });
      continue;
    }
    if (provider.config.visibility === "hidden") {
      unavailable.push({
        value,
        providerId: parsed.providerId,
        modelId: parsed.modelId,
        reason: "The provider is hidden.",
      });
      continue;
    }
    const model = provider.models.find((candidate) => candidate.modelId === parsed.modelId);
    if (!model) {
      unavailable.push({
        value,
        providerId: parsed.providerId,
        modelId: parsed.modelId,
        reason: "The model is not available.",
      });
      continue;
    }
    const requestedLevel = parsed.options?.reasoningLevel;
    const completed =
      requestedLevel && model.config.optionSpecs.reasoningLevel.values.includes(requestedLevel)
        ? parsed
        : completeNewModelSelection(view, parsed);
    if (!completed) {
      unavailable.push({
        value,
        providerId: parsed.providerId,
        modelId: parsed.modelId,
        reason: "The model declares no reasoning level.",
      });
      continue;
    }
    const validation = validateModelSelectionOptions(model, completed);
    if (!validation.ok) {
      unavailable.push({
        value,
        providerId: parsed.providerId,
        modelId: parsed.modelId,
        reason: "The model selection is not valid.",
      });
      continue;
    }
    entries.push({
      entryId: fanOutEntryId(completed.providerId, completed.modelId),
      modelSelection: completed,
    });
    selections.push(completed);
  }
  return { entries, selections, unavailable };
}
