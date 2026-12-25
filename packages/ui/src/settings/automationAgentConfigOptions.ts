import type { OrvletConfigOption, OrvletProvider } from "@orvlet/shared";
import type { ModelSelectionView } from "@orvlet/services";
import type { ModelSelectGroup, ModelSelectGroupItem } from "@/ModelConfigSelect.js";
import {
  buildRegistryModelSelectGroups,
} from "@/lib/modelSelectionGroups.js";
import { decodeCustomModelValue, encodeCustomModelValue } from "@/lib/orvletCustomModelValue.js";
import { resolveV4ModelTriggerLabel } from "@/v4/composer/modelTriggerDisplay.js";

// The scheduled task form must be a pure local draft and must not borrow the workspace default configuration of the writing interface to obtain options;
// Otherwise, merely opening or deleting editors would change the configuration of the current project and draft session.

/** Value of the permission model: Ask before changes. */
export const AUTOMATION_DEFAULT_MODE = "build";

/** The new task must pin the preferredSelection host to specific models instead of preserving a virtual "default models". */
export function resolveAutomationPreferredModelValue(
  view: Pick<ModelSelectionView, "preferredSelection">,
): string | null {
  const preferred = view.preferredSelection;
  return preferred ? encodeCustomModelValue(preferred.providerId, preferred.modelId) : null;
}

// Full access does not run unattended (specs/dec-2026-audit-council-upgrades.md): a new schedule
// cannot pick it. A schedule already saved in Full access keeps its value (listed so it is not rewritten).
const AUTOMATION_MODE_VALUES = ["build", "edit", "plan"] as const;
const FULL_ACCESS_MODE_VALUES: ReadonlySet<string> = new Set(["yolo", "turbo"]);

/** Whether a schedule's stored mode is Full access, which its unattended runs do not use. */
export function isAutomationFullAccessMode(mode: string): boolean {
  return FULL_ACCESS_MODE_VALUES.has(mode);
}

/** The warning shown under the Mode menu for a schedule saved in Full access. */
export const AUTOMATION_FULL_ACCESS_WARNING =
  "Full access does not run unattended. Runs of this schedule use Ask before changes; each run's task shows a notice. The saved mode is kept.";

export function buildAutomationModelSelectGroups(params: {
  selectedProvider: OrvletProvider;
  registrySelectionView: ModelSelectionView;
}): ModelSelectGroup[] {
  return buildRegistryModelSelectGroups(params.selectedProvider, params.registrySelectionView);
}

export function buildAutomationModeOption(currentValue: string): OrvletConfigOption {
  return {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue,
    options: [...AUTOMATION_MODE_VALUES, ...(isAutomationFullAccessMode(currentValue) ? [currentValue] : [])].map(
      (value) => ({ value, name: value }),
    ),
  };
}

function findDirectModelItem(
  modelGroups: readonly ModelSelectGroup[],
  modelValue: string,
): ModelSelectGroupItem | null {
  for (const group of modelGroups) {
    const item = group.items.find((candidate) => candidate.value === modelValue);
    if (item) return item;
  }
  return null;
}

export function resolveAutomationModelItem(
  modelGroups: readonly ModelSelectGroup[],
  modelValue: string,
): ModelSelectGroupItem | null {
  const direct = findDirectModelItem(modelGroups, modelValue);
  if (direct) return direct;

  const separator = modelValue.indexOf("/");
  const qualifiedProviderId = separator > 0 ? modelValue.slice(0, separator) : null;
  const qualifiedModelId = separator > 0 ? modelValue.slice(separator + 1) : modelValue;
  const modelMatches = modelGroups.flatMap((group) =>
    group.items.filter((item) => {
      const decoded = decodeCustomModelValue(item.value);
      return decoded?.modelName === qualifiedModelId;
    }),
  );
  if (qualifiedProviderId) {
    const providerMatches = modelMatches.filter(
      (item) => decodeCustomModelValue(item.value)?.providerId === qualifiedProviderId,
    );
    if (providerMatches.length === 1) return providerMatches[0] ?? null;
  }
  // History automations can only save pure model names; when the same model name spans providers, we cannot guess its source.
  // The workspace runtime may also return packaging such as orvlet-openai-compatible/model; when the provider is unknown,
  // Only the model name is the sole global value that allows menu items to be filled back, avoiding the default model losing its correspondence mapping data.
  return modelMatches.length === 1 ? (modelMatches[0] ?? null) : null;
}

export function resolveAutomationModelTriggerLabel(params: {
  modelGroups: readonly ModelSelectGroup[];
  modelSelectionView?: ModelSelectionView | null;
  modelValue: string;
  fallbackLabel: string;
}): string {
  const selectedItem = resolveAutomationModelItem(params.modelGroups, params.modelValue);
  if (!selectedItem) {
    const decodedModel = decodeCustomModelValue(params.modelValue);
    if (decodedModel?.modelName) {
      // Only the display layer retains the historical model name; the model is not added back to the current candidate list, nor does this change the save or send logic.
      return decodedModel.modelName;
    }

    const separator = params.modelValue.indexOf("/");
    return separator > 0
      ? params.modelValue.slice(separator + 1)
      : params.modelValue.trim() || params.fallbackLabel;
  }

  const selectedModel = decodeCustomModelValue(selectedItem.value);
  const providerId = selectedModel?.providerId;
  const providerName =
    params.modelSelectionView?.providers.find((provider) => provider.providerId === providerId)
      ?.providerName ?? undefined;

  // Automations have already stripped the provider/model protocol prefix themselves and show only the final model name,
  // resulting in the same model identity on the session side and the scheduled task side. Here, we directly replicate the session-side rule,
  // At the same time, keep the integration family consistent with the invalidity value.
  return resolveV4ModelTriggerLabel({
    modelGroups: params.modelGroups,
    normalizedValue: selectedItem.value,
    fallbackLabel: params.fallbackLabel,
    providerId,
    providerName,
  });
}

export function buildAutomationThoughtLevelOption(
  runtimeOption: OrvletConfigOption | undefined,
  currentValue: string,
): OrvletConfigOption | null {
  const options = runtimeOption?.options ?? [];
  if (options.length === 0) return null;
  const validCurrentValue = options.some((option) => option.value === currentValue);
  // Reason: The candidate update is not the user's choice; it cannot be converted into a default failure file/the highest and preserved.
  const resolvedValue = validCurrentValue ? currentValue : "";

  return {
    id: "thought_level",
    name: runtimeOption?.name ?? "Effort",
    category: "thought_level",
    type: "select",
    currentValue: resolvedValue,
    options: options.map((option) => ({ ...option })),
  };
}
