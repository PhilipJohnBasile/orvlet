import type {
  OrvletConfigOption,
  OrvletMessageWithParts,
  ModelSelection,
  OrvletSessionMode,
  OrvletSessionSettingsState,
  OrvletSessionStateSnapshot,
  OrvletTaskModeInfo,
} from "@orvlet/shared";
import {
  formatModelPickerValue as formatSharedModelSelection,
  getOrvletAgentAvailableModes as getSharedOrvletAgentAvailableModes,
  normalizeAvailableOrvletMode as normalizeSharedAvailableOrvletMode,
  orvletSessionSettingsToOrvletConfigOptions,
} from "@orvlet/shared";

export const MODEL_CONFIG_ID = "model";
export const MODE_CONFIG_ID = "mode";
export const THOUGHT_LEVEL_CONFIG_ID = "thought_level";

export function formatModelPickerValue(ref: ModelSelection | undefined): string {
  return formatSharedModelSelection(ref);
}

function resolveLatestMessageModelSelection(
  messages: readonly OrvletMessageWithParts[],
): ModelSelection | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const model = messages[index]?.info.model;
    if (model) {
      return model;
    }
  }
  return undefined;
}

function resolveTaskMetaModelSelectionFromSnapshot(
  snapshot: Pick<OrvletSessionStateSnapshot, "messages" | "settings">,
): ModelSelection | undefined {
  // When resuming history, using the app's current default model may overwrite settings.current,
  // but the model in info.model is still retained for real use. task meta is the history recovery hint,
  // Prefer recording the models actually used by the latest messages, to avoid a stale snapshot continually polluting the task index.
  return resolveLatestMessageModelSelection(snapshot.messages) ?? snapshot.settings.model.current;
}

export function formatTaskMetaModelSelectionFromSnapshot(
  snapshot: Pick<OrvletSessionStateSnapshot, "messages" | "settings">,
): string {
  return formatModelPickerValue(resolveTaskMetaModelSelectionFromSnapshot(snapshot));
}

export function normalizeAvailableOrvletMode(mode: OrvletSessionMode): string {
  return normalizeSharedAvailableOrvletMode(mode);
}

export function getOrvletAgentAvailableModes(): OrvletTaskModeInfo[] {
  return getSharedOrvletAgentAvailableModes();
}

export function settingsToConfigOptions(settings: OrvletSessionSettingsState): OrvletConfigOption[] {
  // The service side has a three-part mode whitelist; edits are not synchronized here.
  // When changing the model, mode_update sets the UI menu covering build/plan/yolo. Reunified here as the shared source of truth.
  return orvletSessionSettingsToOrvletConfigOptions(settings);
}
