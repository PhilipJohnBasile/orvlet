// ── Compatibility with the Old Agreement (Transitional Period)──────────────────────────────
// The remaining 5 Exported by: Old configOptions The project function ( formatModelPickerValue/normalizeAvailableOrvletMode/
// getOrvletAgentModeSelectOptions/getOrvletAgentAvailableModes/
// orvletSessionSettingsToOrvletConfigOptions).
// The consumer: services orvletConfigOptions, UI orvletSessionProjection Waiting for the old.
import { formatModelPickerValue } from "./model-selection.js";
import type { OrvletSessionMode, OrvletSessionSettingsState } from "./orvlet-protocol/index.js";
import type { OrvletConfigOption, OrvletTaskModeInfo } from "./orvlet-task-types-core.js";
const MODEL_CONFIG_ID = "model";
const MODEL_CONFIG_CATEGORY = "model";
const MODE_CONFIG_ID = "mode";
const MODE_CONFIG_CATEGORY = "mode";
const THOUGHT_LEVEL_CONFIG_ID = "thought_level";
const THOUGHT_LEVEL_CONFIG_CATEGORY = "thought_level";
const ORVLET_AGENT_MODE_OPTIONS = [
  {
    id: "build",
    name: "Ask before changes",
    description: "Ask before each file changes.",
  },
  {
    id: "edit",
    name: "Edit automatically",
    description: "Edit selected files or relevant workspace files automatically.",
  },
  {
    id: "plan",
    name: "Plan mode",
    description: "Inspect the code and present a plan before editing.",
  },
  {
    id: "yolo",
    name: "Full access",
    description: "Edit and run commands with fewer confirmations.",
  },
  {
    id: "turbo",
    name: "Turbo",
    description: "Never asks. Runs everything, even outside the sandbox.",
  },
] as const satisfies readonly OrvletTaskModeInfo[];
const ORVLET_AGENT_MODE_ID_SET = new Set<string>(ORVLET_AGENT_MODE_OPTIONS.map((mode) => mode.id));

// OpenRouter sets `:free` as a model ID part of it. UI/configOptions The exhibition
// No longer being separated by false numbers thought level, Otherwise, the draft choice will be silent and true modelId.
export function normalizeAvailableOrvletMode(mode: OrvletSessionMode): string {
  return ORVLET_AGENT_MODE_ID_SET.has(mode) ? mode : "build";
}

export function getOrvletAgentModeSelectOptions(): NonNullable<OrvletConfigOption["options"]> {
  return ORVLET_AGENT_MODE_OPTIONS.map((mode) => ({
    value: mode.id,
    name: mode.name,
    description: mode.description,
  }));
}

export function getOrvletAgentAvailableModes(): OrvletTaskModeInfo[] {
  return ORVLET_AGENT_MODE_OPTIONS.map((mode) => ({ ...mode }));
}

export function orvletSessionSettingsToOrvletConfigOptions(
  settings: OrvletSessionSettingsState,
): OrvletConfigOption[] {
  const configOptions: OrvletConfigOption[] = [
    {
      id: MODEL_CONFIG_ID,
      name: "Model",
      category: MODEL_CONFIG_CATEGORY,
      type: "select",
      currentValue: formatModelPickerValue(settings.model.current),
      options: settings.model.available.map((model) => {
        const modelThoughtLevels = model.reasoning?.levels.map((level) => level.value);
        const modelDefaultThoughtLevel =
          model.reasoning?.defaultLevel &&
          modelThoughtLevels?.includes(model.reasoning.defaultLevel)
            ? model.reasoning.defaultLevel
            : undefined;
        return {
          value: formatModelPickerValue(model.ref),
          name: model.label,
          description: model.description,
          modelProviderId: model.ref.providerId,
          modelProviderName: model.providerLabel ?? model.ref.providerId,
          ...(modelThoughtLevels ? { modelThoughtLevels } : {}),
          ...(modelDefaultThoughtLevel ? { modelDefaultThoughtLevel } : {}),
        };
      }),
    },
    {
      id: MODE_CONFIG_ID,
      name: "Mode",
      category: MODE_CONFIG_CATEGORY,
      type: "select",
      currentValue: normalizeAvailableOrvletMode(settings.mode.current),
      options: getOrvletAgentModeSelectOptions(),
    },
  ];
  if (settings.thoughtLevel.enabled) {
    const thoughtLevelValues = new Set(settings.thoughtLevel.available.map((level) => level.value));
    const defaultThoughtLevel =
      settings.thoughtLevel.defaultLevel &&
      thoughtLevelValues.has(settings.thoughtLevel.defaultLevel)
        ? settings.thoughtLevel.defaultLevel
        : undefined;
    configOptions.push({
      id: THOUGHT_LEVEL_CONFIG_ID,
      name: "Thought Level",
      category: THOUGHT_LEVEL_CONFIG_CATEGORY,
      type: "select",
      currentValue:
        settings.thoughtLevel.current ??
        defaultThoughtLevel ??
        settings.thoughtLevel.available[0]?.value ??
        "",
      options: settings.thoughtLevel.available.map((level) => ({
        value: level.value,
        name: level.label,
        description: level.description,
      })),
    });
  }
  return configOptions;
}
