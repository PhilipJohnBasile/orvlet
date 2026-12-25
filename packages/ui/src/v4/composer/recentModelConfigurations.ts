// Recent model + reasoning level combinations and the mid-task model switch warning preference
// (specs/conversation-actions.md "Model picker: recent configurations and mid-task switches").
// Stored in this renderer's localStorage only; unreadable storage reads as empty / not dismissed.

export interface RecentModelConfiguration {
  providerId: string;
  modelId: string;
  reasoningLevel?: string;
}

export const RECENT_MODEL_CONFIGURATIONS_KEY = "orvlet.recentModelConfigurations.v1";
export const MODEL_SWITCH_WARNING_DISMISSED_KEY = "orvlet.modelSwitchWarning.dismissed.v1";
export const RECENT_MODEL_CONFIGURATION_LIMIT = 5;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function sameConfiguration(a: RecentModelConfiguration, b: RecentModelConfiguration): boolean {
  return (
    a.providerId === b.providerId &&
    a.modelId === b.modelId &&
    (a.reasoningLevel ?? "") === (b.reasoningLevel ?? "")
  );
}

function isRecentModelConfiguration(value: unknown): value is RecentModelConfiguration {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.providerId === "string" &&
    record.providerId.length > 0 &&
    typeof record.modelId === "string" &&
    record.modelId.length > 0 &&
    (record.reasoningLevel === undefined || typeof record.reasoningLevel === "string")
  );
}

/** Adds a configuration at the front, removing an equal older entry and keeping the limit. */
export function pushRecentModelConfiguration(
  list: readonly RecentModelConfiguration[],
  entry: RecentModelConfiguration,
  limit = RECENT_MODEL_CONFIGURATION_LIMIT,
): RecentModelConfiguration[] {
  const normalized: RecentModelConfiguration = {
    providerId: entry.providerId,
    modelId: entry.modelId,
    ...(entry.reasoningLevel ? { reasoningLevel: entry.reasoningLevel } : {}),
  };
  return [normalized, ...list.filter((item) => !sameConfiguration(item, normalized))].slice(
    0,
    limit,
  );
}

export function parseRecentModelConfigurations(raw: string | null): RecentModelConfiguration[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter(isRecentModelConfiguration).slice(0, RECENT_MODEL_CONFIGURATION_LIMIT)
      : [];
  } catch {
    return [];
  }
}

export function readRecentModelConfigurations(
  storage: StorageLike | null = defaultStorage(),
): RecentModelConfiguration[] {
  try {
    return parseRecentModelConfigurations(storage?.getItem(RECENT_MODEL_CONFIGURATIONS_KEY) ?? null);
  } catch {
    return [];
  }
}

export function recordRecentModelConfiguration(
  entry: RecentModelConfiguration,
  storage: StorageLike | null = defaultStorage(),
): RecentModelConfiguration[] {
  const next = pushRecentModelConfiguration(readRecentModelConfigurations(storage), entry);
  try {
    storage?.setItem(RECENT_MODEL_CONFIGURATIONS_KEY, JSON.stringify(next));
  } catch {
    // Storage full or blocked: the list simply is not remembered.
  }
  return next;
}

/** Recent entries whose model is still offered by the picker (available = "provider/model" keys). */
export function filterAvailableRecentConfigurations(
  list: readonly RecentModelConfiguration[],
  isAvailable: (providerId: string, modelId: string) => boolean,
): RecentModelConfiguration[] {
  return list.filter((entry) => isAvailable(entry.providerId, entry.modelId));
}

export function isModelSwitchWarningDismissed(storage: StorageLike | null = defaultStorage()) {
  try {
    return storage?.getItem(MODEL_SWITCH_WARNING_DISMISSED_KEY) === "true";
  } catch {
    return false;
  }
}

export function dismissModelSwitchWarning(storage: StorageLike | null = defaultStorage()): void {
  try {
    storage?.setItem(MODEL_SWITCH_WARNING_DISMISSED_KEY, "true");
  } catch {
    // Not remembered; the warning shows again next time.
  }
}

/**
 * Whether choosing a model should first show the mid-task warning: only in an existing task that
 * already ran with a model, only for a different model, and only while not dismissed.
 */
export function shouldWarnBeforeModelSwitch(input: {
  hasTaskHistory: boolean;
  current: { provider?: string; model?: string } | null | undefined;
  next: { provider: string; model: string };
  dismissed: boolean;
}): boolean {
  if (!input.hasTaskHistory || input.dismissed) return false;
  if (!input.current?.provider || !input.current.model) return false;
  return input.current.provider !== input.next.provider || input.current.model !== input.next.model;
}
