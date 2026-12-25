import { formatModelDisplayName, formatProviderDisplayName } from "@orvlet/shared";
import type { ModelSelectGroup } from "@/ModelConfigSelect.js";

interface V4ModelTriggerDisplay {
  fullLabel: string;
  modelLabel: string;
  providerPrefix?: string;
}

export function formatProviderModelLabel(
  providerName: string | undefined,
  modelName: string,
): string {
  const normalizedProviderName = formatProviderDisplayName(providerName);
  const displayModelName = formatModelDisplayName(modelName);
  return normalizedProviderName ? `${normalizedProviderName} · ${displayModelName}` : displayModelName;
}

export function resolveV4ModelTriggerLabel({
  modelGroups,
  normalizedValue,
  fallbackLabel,
  providerName,
}: {
  modelGroups: readonly ModelSelectGroup[];
  normalizedValue: string;
  fallbackLabel: string;
  providerId: string | undefined;
  providerName?: string;
}): string {
  const selectedGroup = modelGroups.find((group) =>
    group.items.some((item) => item.value === normalizedValue),
  );
  const selectedItem = selectedGroup?.items.find((item) => item.value === normalizedValue);
  if (!selectedGroup || !selectedItem) {
    return fallbackLabel;
  }

  return formatProviderModelLabel(providerName ?? selectedGroup.label, selectedItem.name);
}

export function resolveV4ModelTriggerDisplay({
  modelGroups,
  normalizedValue,
  fallbackLabel,
  providerId,
  providerName,
}: {
  modelGroups: readonly ModelSelectGroup[];
  normalizedValue: string;
  fallbackLabel: string;
  providerId: string | undefined;
  providerName?: string;
}): V4ModelTriggerDisplay {
  const selectedGroup = modelGroups.find((group) =>
    group.items.some((item) => item.value === normalizedValue),
  );
  const selectedItem = selectedGroup?.items.find((item) => item.value === normalizedValue);
  const resolvedProviderName = formatProviderDisplayName(
    providerName ?? selectedGroup?.label ?? providerId,
  );
  const fullLabel = resolveV4ModelTriggerLabel({
    modelGroups,
    normalizedValue,
    fallbackLabel,
    providerId,
    ...(resolvedProviderName ? { providerName: resolvedProviderName } : {}),
  });
  if (!selectedGroup || !selectedItem) {
    return { fullLabel, modelLabel: fallbackLabel };
  }

  const modelLabel = formatModelDisplayName(selectedItem.name);
  if (!resolvedProviderName) {
    return { fullLabel, modelLabel };
  }

  return {
    fullLabel,
    providerPrefix: `${resolvedProviderName} · `,
    modelLabel,
  };
}
