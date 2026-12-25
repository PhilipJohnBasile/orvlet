// Readers for the ACP session options, models, modes and commands an agent reports
// (specs/external-agents.md, "Session options"). Tolerant: anything malformed is dropped.
import type { ExternalAgentCommandInfo, ExternalAgentOption, ExternalAgentOptionValue } from "@orvlet/contracts";
import { asRecord } from "./acp-wire.js";
import { isBooleanConfigOption, normalizeBooleanOptionValue } from "./antigravity-acp-helpers.js";
export {
  acpModelsToDiscover,
  createAcpLearnedModelOptionsStore,
  hashLearnedCacheKey,
  withAcpLearnedModelOptions,
  type AcpCatalogModelEntry,
  type AcpLearnedBindingInput,
  type AcpLearnedModelOptionsMap,
  type AcpLearnedModelOptionsStore,
  type AcpLearnedModelOptionsStoreOptions,
} from "./acp-learned-model-options.js";

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// ---- Session options, models, modes and commands (specs/external-agents.md, "Session options") ----

const OPTION_CATEGORIES = new Set(["model", "mode", "thought_level"]);
const MODEL_SCOPED_OPTION_IDS = new Set([
  "thought_level",
  "thinking_level",
  "reasoning_effort",
  "reasoningEffort",
  "effort",
]);
const MAX_AGENT_VERSION_LENGTH = 128;

/** Extracts bounded `agentInfo.version` from an ACP `initialize` result, or `null` when absent. */
export function acpAgentVersionOf(initializeResult: unknown): string | null {
  const version = stringOf(asRecord(asRecord(initializeResult).agentInfo).version)?.trim();
  return version ? version.slice(0, MAX_AGENT_VERSION_LENGTH) : null;
}

/** Whether a session option is model-scoped (e.g. `thought_level` / reasoning effort, `model_config`). */
export function isAcpModelScopedOption(
  option: Pick<ExternalAgentOption, "id" | "category">,
  rawCategory?: string,
): boolean {
  return (
    option.category === "thought_level" ||
    rawCategory === "model_config" ||
    MODEL_SCOPED_OPTION_IDS.has(option.id)
  );
}

function optionValuesOf(raw: unknown): ExternalAgentOptionValue[] {
  if (!Array.isArray(raw)) return [];
  const values: ExternalAgentOptionValue[] = [];
  const push = (item: unknown) => {
    const record = asRecord(item);
    const id = stringOf(record.value) ?? stringOf(record.id) ?? stringOf(record.modelId);
    if (!id) return;
    const description = stringOf(record.description);
    values.push({ id, name: stringOf(record.name) ?? id, ...(description ? { description } : {}) });
  };
  for (const item of raw) {
    const group = asRecord(item);
    // A select option may group its values: `{ group, name, options: [...] }`.
    if (Array.isArray(group.options)) group.options.forEach(push);
    else push(item);
  }
  return values;
}

/** `configOptions` (ACP session config options) plus IDs that use boolean wire values (e.g. Auto review). */
export function configOptionsWithTypes(raw: unknown): {
  options: ExternalAgentOption[];
  booleanIds: string[];
  modelOptionIds: string[];
} {
  if (!Array.isArray(raw)) return { options: [], booleanIds: [], modelOptionIds: [] };
  const options: ExternalAgentOption[] = [];
  const booleanIds: string[] = [];
  const modelOptionIds: string[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    const id = stringOf(record.id);
    if (!id) continue;
    const rawCategory = stringOf(record.category);
    const normalizedCategory: ExternalAgentOption["category"] =
      rawCategory && OPTION_CATEGORIES.has(rawCategory)
        ? (rawCategory as ExternalAgentOption["category"])
        : MODEL_SCOPED_OPTION_IDS.has(id)
          ? "thought_level"
          : "other";
    const description = stringOf(record.description);
    if (isBooleanConfigOption(record)) {
      if (record.currentValue === undefined) continue;
      booleanIds.push(id);
      const built: ExternalAgentOption = {
        id,
        name: stringOf(record.name) ?? id,
        category: normalizedCategory,
        ...(description ? { description } : {}),
        currentValue: normalizeBooleanOptionValue(record.currentValue),
        values: [
          { id: "on", name: "On" },
          { id: "off", name: "Off" },
        ],
      };
      options.push(built);
      if (isAcpModelScopedOption(built, rawCategory)) modelOptionIds.push(id);
      continue;
    }
    const current = stringOf(record.currentValue);
    if (current === undefined) continue;
    if (record.type !== undefined && record.type !== "select") continue;
    const built: ExternalAgentOption = {
      id,
      name: stringOf(record.name) ?? id,
      category: normalizedCategory,
      ...(description ? { description } : {}),
      currentValue: current,
      values: optionValuesOf(record.options),
    };
    options.push(built);
    if (isAcpModelScopedOption(built, rawCategory)) modelOptionIds.push(id);
  }
  return { options, booleanIds, modelOptionIds };
}

/** `configOptions` (ACP session config options) as shared option records. */
export function configOptionsOf(raw: unknown): ExternalAgentOption[] {
  return configOptionsWithTypes(raw).options;
}

/** The ids used for the legacy `models` and `modes` session fields, which are set with their own methods. */
export const ACP_MODEL_OPTION_ID = "model";
export const ACP_MODE_OPTION_ID = "mode";

/**
 * Options from a `session/new` or `session/load` result: `configOptions` first, then the legacy
 * `models` and `modes` lists for any category `configOptions` did not already cover. `legacyIds`
 * names the options synthesized from those legacy lists: only they are set with
 * `session/set_model` / `session/set_mode`. An agent may use the id `mode` (or `model`) for a real
 * config option (fx does, row 3112); that option is set with `session/set_config_option` like any other.
 */
export function sessionOptionsAndLegacyIds(result: unknown): {
  options: ExternalAgentOption[];
  legacyIds: string[];
  booleanIds: string[];
  modelOptionIds: string[];
  modelsFromModelSelect: boolean;
} {
  const record = asRecord(result);
  const { options, booleanIds, modelOptionIds } = configOptionsWithTypes(record.configOptions);
  const legacyIds: string[] = [];
  const has = (category: string) => options.some((option) => option.category === category);
  const modelsFromModelSelect = has("model");
  const models = asRecord(record.models);
  if (!modelsFromModelSelect && stringOf(models.currentModelId) && Array.isArray(models.availableModels)) {
    options.push({
      id: ACP_MODEL_OPTION_ID,
      name: "Model",
      category: "model",
      currentValue: models.currentModelId as string,
      values: optionValuesOf(models.availableModels),
      allowCustom: true,
    });
    legacyIds.push(ACP_MODEL_OPTION_ID);
  }
  const modes = asRecord(record.modes);
  if (!has("mode") && stringOf(modes.currentModeId) && Array.isArray(modes.availableModes)) {
    options.push({
      id: ACP_MODE_OPTION_ID,
      name: "Mode",
      category: "mode",
      currentValue: modes.currentModeId as string,
      values: optionValuesOf(modes.availableModes),
    });
    legacyIds.push(ACP_MODE_OPTION_ID);
  }
  return { options, legacyIds, booleanIds, modelOptionIds, modelsFromModelSelect };
}

export function sessionOptionsOf(result: unknown): ExternalAgentOption[] {
  return sessionOptionsAndLegacyIds(result).options;
}

/**
 * Extracts the active model's learned model-scoped options (`thought_level` / `model_config`) from
 * a `session/new` / `session/load` result. Skips empty cold-start placeholders without an explicit
 * model select (`#41850`, row 3305).
 */
export function extractCurrentModelLearnedOptions(
  sessionResult: unknown,
): { readonly modelId: string; readonly options: ExternalAgentOption[] } | undefined {
  const parsed = sessionOptionsAndLegacyIds(sessionResult);
  const modelOption = parsed.options.find((option) => option.category === "model");
  const currentModelId = modelOption?.currentValue?.trim();
  if (!currentModelId) return undefined;
  const nonLegacyOptions = parsed.options.filter((option) => !parsed.legacyIds.includes(option.id));
  if (nonLegacyOptions.length === 0 && !parsed.modelsFromModelSelect) {
    return undefined;
  }
  const scopedIds = new Set(parsed.modelOptionIds);
  return {
    modelId: currentModelId,
    options: parsed.options.filter((option) => scopedIds.has(option.id)),
  };
}

/** ACP commands are untrusted input: bound the catalog and every free-text field (row 3096). */
export const MAX_ACP_COMMANDS = 256;
const MAX_COMMAND_NAME_LENGTH = 256;
const MAX_COMMAND_DESCRIPTION_LENGTH = 2_000;
const MAX_COMMAND_HINT_LENGTH = 256;

function boundedText(value: string | undefined, max: number): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/** The commands of an `available_commands_update`. */
export function availableCommandsOf(update: Record<string, unknown>): ExternalAgentCommandInfo[] {
  const raw = update.availableCommands;
  if (!Array.isArray(raw)) return [];
  const commands: ExternalAgentCommandInfo[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (commands.length >= MAX_ACP_COMMANDS) break;
    const record = asRecord(item);
    const name = boundedText(stringOf(record.name), MAX_COMMAND_NAME_LENGTH);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const hint = boundedText(stringOf(asRecord(record.input).hint), MAX_COMMAND_HINT_LENGTH);
    commands.push({
      name,
      description: boundedText(stringOf(record.description), MAX_COMMAND_DESCRIPTION_LENGTH) ?? "",
      ...(hint ? { inputHint: hint } : {}),
    });
  }
  return commands;
}
