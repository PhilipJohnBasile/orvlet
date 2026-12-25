// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Pure Command Center execution actions for switching the active conversation's model, switching
 * reasoning depth, and loading/unloading local Orvlet Engine models (specs/command-palette-actions.md).
 *
 * Kept outside `packages/ui/src/v4/composer/` so composer UI remains free of provider-template
 * identity branches (row 3224).
 */
import {
  ORVLET_AGENT_PROVIDER,
  ORVLET_ENGINE_TEMPLATE_ID,
  formatModelDisplayName,
  type ModelSelection,
  type OrvletEngineModel,
  type OrvletEngineSupervisorState,
} from "@orvlet/shared";
import type { ModelPickerVisibility } from "@orvlet/shared/model-picker-visibility";
import type { ModelSelectionView } from "@orvlet/services";
import {
  applyModelPickerVisibility,
  modelItemRef,
  parseTypedModelSelections,
} from "@/lib/modelPickerModel.js";
import { buildRegistryModelSelectGroups } from "@/lib/modelSelectionGroups.js";
import { resolveModelThoughtOption } from "@/lib/modelThoughtOption.js";
import { encodeCustomModelValue } from "@/lib/orvletCustomModelValue.js";
import {
  resolveResidentLocalModelIndex,
  type ResidentModelAnnotation,
} from "@/lib/residentLocalModels.js";
import { formatReasoningLevelLabel } from "@/v4/configChangeNotice.js";
export {
  executeCommandCenterEngineAction,
  executeCommandCenterModelAction,
  executeCommandCenterThoughtAction,
  filterCommandCenterExecutionActions,
  type CommandCenterEngineService,
} from "@/command-center/commandCenterExecutionExecutors.js";

export interface CommandCenterModelAction {
  readonly kind: "switch-model";
  readonly id: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly name: string;
  readonly providerLabel: string;
  readonly isCurrent: boolean;
  readonly resident: ResidentModelAnnotation | null;
  readonly reasoningLevel?: string;
  readonly reasoningLabel?: string;
  readonly keywords: readonly string[];
}

export interface CommandCenterThoughtAction {
  readonly kind: "switch-thought";
  readonly id: string;
  readonly level: string;
  readonly label: string;
  readonly modelLabel: string;
  readonly isCurrent: boolean;
  readonly keywords: readonly string[];
}

export type CommandCenterEngineAction =
  | {
      readonly kind: "engine-unload";
      readonly id: string;
      readonly modelId: string;
      readonly modelName: string;
      readonly weightsBytes?: number;
      readonly subtitle: string;
      readonly keywords: readonly string[];
    }
  | {
      readonly kind: "engine-load";
      readonly id: string;
      readonly modelId: string;
      readonly modelName: string;
      readonly sizeBytes?: number;
      readonly subtitle: string;
      readonly engineModel?: OrvletEngineModel;
      readonly keywords: readonly string[];
    };

export interface CommandCenterExecutionActions {
  readonly models: readonly CommandCenterModelAction[];
  readonly thoughts: readonly CommandCenterThoughtAction[];
  readonly engine: readonly CommandCenterEngineAction[];
}

export interface CommandCenterActiveSelection {
  readonly providerId: string;
  readonly modelId: string;
  readonly reasoningLevel: string;
}

const FRIENDLY_REASONING_LABELS: Readonly<Record<string, string>> = {
  disabled: "Off",
  false: "Off",
  no: "Off",
  none: "Off",
  nothink: "Off",
  "no-think": "Off",
  no_think: "Off",
  off: "Off",
  default: "Default",
  enable: "On",
  enabled: "On",
  on: "On",
  true: "On",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  "extra-high": "Extra high",
  extra_high: "Extra high",
  xhigh: "Extra high",
  max: "Max",
  ultra: "Ultra",
};

export function formatCommandCenterReasoningLabel(level: string): string {
  const normalized = level.trim().toLowerCase();
  if (!normalized) return "Default";
  return FRIENDLY_REASONING_LABELS[normalized] ?? formatReasoningLevelLabel(level);
}

function formatByteSize(bytes: number | undefined): string | undefined {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return undefined;
  return bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GB`
    : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

/** Resolves the active conversation's provider/model/reasoning selection from draft or Host default. */
export function resolveCommandCenterActiveSelection(
  view: ModelSelectionView | null | undefined,
  draftSelection: ModelSelection | null | undefined,
): CommandCenterActiveSelection | null {
  const candidate = draftSelection?.providerId && draftSelection?.modelId
    ? draftSelection
    : view?.effectiveSelection ?? null;
  if (!candidate?.providerId || !candidate?.modelId) return null;
  return {
    providerId: candidate.providerId,
    modelId: candidate.modelId,
    reasoningLevel: candidate.options?.reasoningLevel?.trim() ?? "",
  };
}

const EMPTY_VISIBILITY: ModelPickerVisibility = { hidden: [], pinned: [] };

export function buildCommandCenterExecutionActions(input: {
  modelSelectionView: ModelSelectionView | null;
  modelPickerVisibility?: ModelPickerVisibility;
  activeSelection: CommandCenterActiveSelection | null;
  engineState: OrvletEngineSupervisorState | null;
  installedEngineModels?: readonly OrvletEngineModel[];
  canSwitchConversationModel?: boolean;
  canManageLocalEngine?: boolean;
  query?: string;
}): CommandCenterExecutionActions {
  const {
    modelSelectionView,
    modelPickerVisibility = EMPTY_VISIBILITY,
    activeSelection,
    engineState,
    installedEngineModels = [],
    canSwitchConversationModel = true,
    canManageLocalEngine = true,
    query = "",
  } = input;

  const residentIndex = resolveResidentLocalModelIndex(engineState);
  const models: CommandCenterModelAction[] = [];
  const thoughts: CommandCenterThoughtAction[] = [];
  const engine: CommandCenterEngineAction[] = [];

  if (canSwitchConversationModel && modelSelectionView) {
    const currentRawValue = activeSelection
      ? encodeCustomModelValue(activeSelection.providerId, activeSelection.modelId)
      : "";
    const groups = applyModelPickerVisibility(
      buildRegistryModelSelectGroups(ORVLET_AGENT_PROVIDER, modelSelectionView, residentIndex),
      modelPickerVisibility,
      currentRawValue,
    );

    const levelsForModel = (ref: { providerId: string; modelId: string }): string[] =>
      resolveModelThoughtOption({
        modelSelectionView,
        providerId: ref.providerId,
        modelId: ref.modelId,
      })?.options?.map((option) => option.value) ?? [];

    // One-step "<model> <level>" combinations (e.g. "opus high") when the query names both.
    const typedSelections = query.trim()
      ? parseTypedModelSelections(groups, query, levelsForModel)
      : [];
    const itemByValue = new Map(
      groups.flatMap((group) => group.items.map((item) => [item.value, { group, item }] as const)),
    );

    for (const typed of typedSelections) {
      const matched = itemByValue.get(typed.modelValue);
      const ref = matched ? modelItemRef(matched.item) : null;
      if (!matched || !ref) continue;
      const reasoningLabel = formatCommandCenterReasoningLabel(typed.level);
      const resident = matched.item.residentLabel
        ? {
            residentLabel: matched.item.residentLabel,
            residentTitle: matched.item.residentTitle ?? "Loaded in memory",
          }
        : null;
      models.push({
        kind: "switch-model",
        id: `switch-model:${ref.providerId}:${ref.modelId}:${typed.level}`,
        providerId: ref.providerId,
        modelId: ref.modelId,
        name: matched.item.name,
        providerLabel: matched.group.label,
        isCurrent:
          activeSelection?.providerId === ref.providerId &&
          activeSelection?.modelId === ref.modelId &&
          activeSelection?.reasoningLevel === typed.level,
        resident,
        reasoningLevel: typed.level,
        reasoningLabel,
        keywords: [
          "model",
          "switch",
          "reasoning",
          "thinking",
          ref.providerId,
          ref.modelId,
          matched.item.name,
          matched.group.label,
          typed.level,
          reasoningLabel,
          ...(resident ? ["loaded", "local", "engine", "resident"] : []),
        ],
      });
    }

    const baseModels: CommandCenterModelAction[] = [];
    for (const group of groups) {
      for (const item of group.items) {
        const ref = modelItemRef(item);
        if (!ref) continue;
        const resident = item.residentLabel
          ? {
              residentLabel: item.residentLabel,
              residentTitle: item.residentTitle ?? "Loaded in memory",
            }
          : null;
        baseModels.push({
          kind: "switch-model",
          id: `switch-model:${ref.providerId}:${ref.modelId}`,
          providerId: ref.providerId,
          modelId: ref.modelId,
          name: item.name,
          providerLabel: group.label,
          isCurrent:
            activeSelection?.providerId === ref.providerId &&
            activeSelection?.modelId === ref.modelId,
          resident,
          keywords: [
            "model",
            "switch",
            "switch model",
            ref.providerId,
            ref.modelId,
            item.name,
            group.label,
            ...(resident ? ["loaded", "local", "engine", "resident"] : []),
          ],
        });
      }
    }

    // Resident (zero-cold-start) local models sort to the top of the model list, followed by current.
    baseModels.sort((left, right) => {
      const leftRank = left.resident ? 0 : left.isCurrent ? 1 : 2;
      const rightRank = right.resident ? 0 : right.isCurrent ? 1 : 2;
      return leftRank - rightRank;
    });
    models.push(...baseModels);

    // Reasoning depth options for the active conversation's model.
    if (activeSelection) {
      const thoughtOption = resolveModelThoughtOption({
        modelSelectionView,
        providerId: activeSelection.providerId,
        modelId: activeSelection.modelId,
        currentValue: activeSelection.reasoningLevel,
      });
      if (thoughtOption?.options && thoughtOption.options.length >= 2) {
        const modelLabel = formatModelDisplayName(activeSelection.modelId);
        for (const option of thoughtOption.options) {
          const levelLabel = formatCommandCenterReasoningLabel(option.value);
          thoughts.push({
            kind: "switch-thought",
            id: `switch-thought:${option.value}`,
            level: option.value,
            label: levelLabel,
            modelLabel,
            isCurrent: activeSelection.reasoningLevel === option.value,
            keywords: [
              "reasoning",
              "thinking",
              "thought",
              "depth",
              "effort",
              "level",
              option.value,
              levelLabel,
              modelLabel,
            ],
          });
        }
      }
    }
  }

  // Local Orvlet Engine actions (never auto-starts a stopped engine).
  if (canManageLocalEngine && engineState && engineState.process !== "unavailable") {
    const loaded = engineState.process === "running" ? engineState.status?.model : null;
    if (loaded?.id) {
      const displayName = formatModelDisplayName(loaded.name?.trim() || loaded.id);
      const size = formatByteSize(loaded.weightsBytes);
      engine.push({
        kind: "engine-unload",
        id: `engine-unload:${loaded.id}`,
        modelId: loaded.id,
        modelName: displayName,
        ...(typeof loaded.weightsBytes === "number" && loaded.weightsBytes > 0
          ? { weightsBytes: loaded.weightsBytes }
          : {}),
        subtitle: size ? `${displayName} (${size})` : displayName,
        keywords: [
          "unload",
          "local",
          "model",
          "engine",
          "orvlet engine",
          "free",
          "memory",
          "vram",
          "eject",
          loaded.id,
          displayName,
        ],
      });
    }

    const seenLoadIds = new Set<string>();
    const loadedIds = residentIndex?.engineModelIds ?? new Set<string>();

    // When the engine is already running, include all installed chat models returned by the engine.
    for (const model of installedEngineModels) {
      if (model.kind !== "chat" || !model.id || loadedIds.has(model.id) || seenLoadIds.has(model.id)) {
        continue;
      }
      seenLoadIds.add(model.id);
      const displayName = formatModelDisplayName(model.name?.trim() || model.id);
      const size = formatByteSize(model.sizeBytes);
      engine.push({
        kind: "engine-load",
        id: `engine-load:${model.id}`,
        modelId: model.id,
        modelName: displayName,
        ...(model.sizeBytes > 0 ? { sizeBytes: model.sizeBytes } : {}),
        subtitle: size ? `Orvlet Engine · ${size}` : "Orvlet Engine",
        engineModel: model,
        keywords: [
          "load",
          "local",
          "model",
          "engine",
          "orvlet engine",
          "warm",
          model.id,
          displayName,
        ],
      });
    }

    // Also include configured Orvlet Engine provider models from ModelSelectionView so users can
    // load a local model directly even while the engine is stopped (zero passive startup).
    if (modelSelectionView) {
      for (const provider of modelSelectionView.providers) {
        if (provider.templateId !== ORVLET_ENGINE_TEMPLATE_ID) continue;
        for (const model of provider.models) {
          if (!model.modelId || loadedIds.has(model.modelId) || seenLoadIds.has(model.modelId)) {
            continue;
          }
          seenLoadIds.add(model.modelId);
          const displayName = formatModelDisplayName(model.modelId);
          engine.push({
            kind: "engine-load",
            id: `engine-load:${model.modelId}`,
            modelId: model.modelId,
            modelName: displayName,
            subtitle: "Orvlet Engine",
            keywords: [
              "load",
              "local",
              "model",
              "engine",
              "orvlet engine",
              "warm",
              model.modelId,
              displayName,
            ],
          });
        }
      }
    }
  }

  return { models, thoughts, engine };
}
