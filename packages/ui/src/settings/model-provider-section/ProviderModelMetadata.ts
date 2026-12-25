/* oxlint-disable eslint(max-lines) -- Model Config window, Draft, Examination and discontinuity Overlay must share the same field, avoiding a second set of UI rules. */
import type { ProviderSettingsFormModel } from "@/lib/providerSettingsFormTypes.js";
import {
  modelLifecycleSchema,
  modelRequestControlsSchema,
  resolveToolCallingMode,
  type ModelInputFormatData,
  type FallbackModelRef,
  type ModelLifecycleRecord,
  type ModelLifecycleStage,
  type ModelPriceData,
  type ModelRequestControls,
  type ModelSurface,
  type PromptProfilePreference,
  type ToolCallingMode,
} from "@orvlet/shared/model-config";
import {
  EnumOptionSpecConfig,
  extractManualModelConfig,
  clearManualModelConfig,
  type ModelConfigObject,
} from "@orvlet/provider";
import { parseOllamaNumCtxDraft } from "@/settings/model-provider-section/ollamaNumCtxDraft.js";

export type ProviderModelInputFormatDraft = ModelInputFormatData;

export interface ProviderModelPriceDraft {
  inputPerMillion: string;
  outputPerMillion: string;
  cachedInputPerMillion: string;
  cacheWritePerMillion: string;
}

const PRICE_FIELDS = ["inputPerMillion", "outputPerMillion", "cachedInputPerMillion", "cacheWritePerMillion"] as const;
const MAX_PRICE_PER_MILLION = 1_000_000;

function priceDraftValue(value: number | undefined): string {
  return value === undefined ? "" : String(value);
}

/** Parses the price inputs; an empty input is unset. Returns null when an input is not a price. */
export function parseProviderModelPriceDraft(
  draft: ProviderModelPriceDraft,
): ModelPriceData | undefined | null {
  const price: Record<string, number> = {};
  for (const field of PRICE_FIELDS) {
    const text = draft[field].trim();
    if (!text) continue;
    if (!/^\d+(\.\d+)?$|^\.\d+$/.test(text)) return null;
    const value = Number(text);
    if (!Number.isFinite(value) || value < 0 || value > MAX_PRICE_PER_MILLION) return null;
    price[field] = value;
  }
  return Object.keys(price).length === 0 ? undefined : (price as ModelPriceData);
}

/** One availability record as edited (specs/model-capability-lifecycle.md); text fields may be empty. */
export interface ProviderModelLifecycleDraft {
  surface: ModelSurface;
  stage: ModelLifecycleStage;
  date: string;
  restricted: boolean;
  source: string;
  note: string;
  /** The day trial, credit or partnership access ends, `YYYY-MM-DD`; empty or absent is unset. */
  accessEnds?: string;
}

export function lifecycleRecordToDraft(record: ModelLifecycleRecord): ProviderModelLifecycleDraft {
  return {
    surface: record.surface,
    stage: record.stage,
    date: record.date ?? "",
    restricted: record.restricted === true,
    source: record.source ?? "",
    note: record.note ?? "",
    accessEnds: record.accessEnds ?? "",
  };
}

/**
 * Parses the edited availability records: empty text fields are unset. Returns null when a record
 * is invalid (an impossible date, a non-https source, two records for one surface).
 */
export function parseProviderModelLifecycleDraft(
  drafts: readonly ProviderModelLifecycleDraft[],
): ModelLifecycleRecord[] | undefined | null {
  if (drafts.length === 0) return undefined;
  const records = drafts.map((draft) => ({
    surface: draft.surface,
    stage: draft.stage,
    ...(draft.date.trim() ? { date: draft.date.trim() } : {}),
    ...(draft.restricted ? { restricted: true } : {}),
    ...(draft.source.trim() ? { source: draft.source.trim() } : {}),
    ...(draft.note.trim() ? { note: draft.note.trim() } : {}),
    ...(draft.accessEnds?.trim() ? { accessEnds: draft.accessEnds.trim() } : {}),
  }));
  const parsed = modelLifecycleSchema.safeParse(records);
  return parsed.success ? parsed.data : null;
}

/** The declaration to save: an empty declaration is none. Returns null when it is invalid. */
export function parseProviderModelRequestControlsDraft(
  controls: ModelRequestControls | null | undefined,
): ModelRequestControls | undefined | null {
  if (!controls) return undefined;
  const compact = Object.fromEntries(Object.entries(controls).filter(([, value]) => value !== undefined));
  if (Object.keys(compact).length === 0) return undefined;
  const parsed = modelRequestControlsSchema.safeParse(compact);
  return parsed.success ? parsed.data : null;
}

export interface ProviderModelDraftValues {
  idValue: string;
  contextWindowValue: string;
  maxOutputTokensValue: string;
  inputFormatValue: ProviderModelInputFormatDraft;
  enabledValue?: boolean;
  useRecommendedConfigValue?: boolean;
  /** Only when the fixed mode of this Draft is switched back to the recommended mode is the empty value already available as Overlay. */
  clearPersonalConfigValue?: boolean;
  /** The field source reflects the user's intent, independent of whether the whole form is valid or whether the number exactly equals the recommendation. */
  overriddenFieldsValue?: readonly string[];
  supportsJsonSchemaOutputValue?: boolean;
  supportsNativeWebSearchValue?: boolean;
  supportsMidConversationSystemValue?: boolean;
  /** Prompt size (specs/provider-neutral-models.md "Prompt size"); auto is stored as the absent value. */
  promptProfileValue: PromptProfilePreference;
  /** Tool calling (specs/local-model-agent-aids.md); the default for the model is stored as the absent value. */
  toolCallingValue: ToolCallingMode;
  /**
   * Edit format (specs/hashline-edits.md); replace is stored as the absent value. Absent keeps the
   * stored value unchanged.
   */
  editFormatValue?: "replace" | "hashline";
  /**
   * Tool profile (specs/flint-model-library.md); all is stored as the absent value. Absent keeps the
   * stored value unchanged.
   */
  toolProfileValue?: "all" | "coding-agent" | "bash-only";
  /**
   * Anthropic request rules (specs/anthropic-5x-compatibility.md); auto is stored as the absent
   * value. Absent keeps the stored value unchanged.
   */
  anthropicRequestRulesValue?: "auto" | "5x" | "earlier";
  /**
   * Ollama keep-alive before each request (specs/local-model-agent-aids.md); "none" is stored as
   * the absent value. Absent keeps the stored value unchanged.
   */
  ollamaKeepAliveValue?: "none" | "30m" | "2h" | "-1";
  /** Per-request local Ollama context length; empty means use the server default. */
  ollamaNumCtxValue?: string;
  /** Price in US dollars per million tokens (specs/model-cost-and-budgets.md); empty means unset. */
  priceValue: ProviderModelPriceDraft;
  /**
   * Ordered fallback models (specs/provider-neutral-models.md "Model fallback"); empty is unset.
   * Absent keeps the stored list unchanged.
   */
  fallbackModelsValue?: readonly FallbackModelRef[];
  /**
   * Request controls the model accepts on this provider (specs/model-capability-lifecycle.md);
   * null or empty is none. Absent keeps the stored declaration unchanged.
   */
  requestControlsValue?: ModelRequestControls | null;
  /** Availability records per surface; empty is none. Absent keeps the stored records unchanged. */
  lifecycleValue?: readonly ProviderModelLifecycleDraft[];
  reasoningLevelValuesValue: readonly string[];
  reasoningLevelMapValue: string;
}

export type ProviderModelDraftCommitResult =
  | { status: "commit"; model: ProviderSettingsFormModel }
  | {
      status: "invalid";
      field:
        | "id"
        | "contextWindow"
        | "maxOutputTokens"
        | "inputFormat"
        | "reasoningLevelValues"
        | "reasoningLevelMap"
        | "price"
        | "requestControls"
        | "lifecycle";
    };

export function createProviderModelDraftValues(
  model: ProviderSettingsFormModel,
): ProviderModelDraftValues {
  // When configuration is incomplete, the editor is an entry point for repair, not an error before opening; number values keep the entry empty, and capacity controls keep their initial values.
  const properties = model.config.properties ?? {};
  const inputFormat = properties?.inputFormat;
  return {
    idValue: model.modelId,
    // The editor only personalizes the actual input of Overlay; inherited UI values are displayed as placeholders.
    contextWindowValue:
      model.personalConfig.properties?.contextWindow == null
        ? ""
        : String(model.personalConfig.properties.contextWindow),
    maxOutputTokensValue:
      model.personalConfig.optionSpecs?.maxOutputTokens?.max == null
        ? ""
        : String(model.personalConfig.optionSpecs.maxOutputTokens.max),
    inputFormatValue: {
      supportsText: inputFormat?.supportsText ?? true,
      supportsImage: inputFormat?.supportsImage ?? false,
      supportsVideo: inputFormat?.supportsVideo ?? false,
      supportsAudio: inputFormat?.supportsAudio ?? false,
      supportsPdf: inputFormat?.supportsPdf ?? false,
    },
    enabledValue: model.config.enabled !== false,
    useRecommendedConfigValue: model.useRecommendedConfig !== false,
    clearPersonalConfigValue: false,
    overriddenFieldsValue: personalDraftFieldKeys(model.personalConfig),
    supportsJsonSchemaOutputValue: properties.supportsJsonSchemaOutput ?? false,
    supportsNativeWebSearchValue: properties.supportsNativeWebSearch ?? false,
    supportsMidConversationSystemValue: properties.supportsMidConversationSystem ?? false,
    promptProfileValue: properties.promptProfile ?? "auto",
    toolCallingValue: resolveToolCallingMode({
      preference: properties.toolCalling,
      supportsToolCall: properties.supportsToolCall,
    }),
    ollamaKeepAliveValue: properties.ollamaKeepAlive ?? "none",
    ollamaNumCtxValue:
      model.personalConfig.properties?.ollamaNumCtx == null
        ? ""
        : String(model.personalConfig.properties.ollamaNumCtx),
    editFormatValue: properties.editFormat ?? "replace",
    toolProfileValue: properties.toolProfile ?? "all",
    anthropicRequestRulesValue: properties.anthropicRequestRules ?? "auto",
    priceValue: {
      inputPerMillion: priceDraftValue(properties.price?.inputPerMillion),
      outputPerMillion: priceDraftValue(properties.price?.outputPerMillion),
      cachedInputPerMillion: priceDraftValue(properties.price?.cachedInputPerMillion),
      cacheWritePerMillion: priceDraftValue(properties.price?.cacheWritePerMillion),
    },
    fallbackModelsValue: [...(properties.fallbackModels ?? [])],
    requestControlsValue: properties.requestControls ? structuredClone(properties.requestControls) : null,
    lifecycleValue: (properties.lifecycle ?? []).map(lifecycleRecordToDraft),
    reasoningLevelValuesValue: [...(model.config.optionSpecs?.reasoningLevel?.values ?? [])],
    reasoningLevelMapValue:
      typeof model.personalConfig.optionSpecs?.reasoningLevel?.map === "string"
        ? model.personalConfig.optionSpecs.reasoningLevel.map
        : "",
  };
}

function personalDraftFieldKeys(config: ModelConfigObject): string[] {
  const result: string[] = [];
  for (const key of [
    "supportsJsonSchemaOutput",
    "supportsNativeWebSearch",
    "supportsMidConversationSystem",
  ] as const) {
    if (config.properties?.[key] != null) result.push(`${key}Value`);
  }
  if (config.optionSpecs?.reasoningLevel?.values != null) result.push("reasoningLevelValuesValue");
  for (const [key, value] of Object.entries(config.properties?.inputFormat ?? {})) {
    if (value != null) result.push(`inputFormatValue.${key}`);
  }
  return result;
}

function parsePositiveIntegerDraft(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

export function resolveProviderModelDraftCommit({
  currentModel,
  draft,
}: {
  currentModel: ProviderSettingsFormModel;
  draft: ProviderModelDraftValues;
}): ProviderModelDraftCommitResult {
  if (draft.clearPersonalConfigValue && currentModel.inheritedConfig) {
    // Cut back recommendations only reinstall the comparative base line, cannot be unconditionally empty at the final submission, otherwise the new edition will be slurred after reinstallation.
    currentModel = {
      ...currentModel,
      personalConfig: clearManualModelConfig(currentModel.personalConfig),
      config: { ...currentModel.inheritedConfig, enabled: currentModel.config.enabled },
    };
  }
  const modelId = draft.idValue.trim();
  if (!modelId) {
    return { status: "invalid", field: "id" };
  }

  const ollamaNumCtx = parseOllamaNumCtxDraft(draft.ollamaNumCtxValue);
  if (ollamaNumCtx === null) {
    // Keep invalid context lengths from reaching persisted model settings.
    return { status: "invalid", field: "contextWindow" };
  }

  const useRecommendedConfig = draft.useRecommendedConfigValue !== false;
  const inherited = useRecommendedConfig ? currentModel.inheritedConfig : undefined;
  const contextWindow = draft.contextWindowValue.trim()
    ? parsePositiveIntegerDraft(draft.contextWindowValue)
    : (inherited?.properties?.contextWindow ?? null);
  if (contextWindow === null) {
    return { status: "invalid", field: "contextWindow" };
  }

  const maxOutputTokens = draft.maxOutputTokensValue.trim()
    ? parsePositiveIntegerDraft(draft.maxOutputTokensValue)
    : undefined;
  if (maxOutputTokens === null || (!useRecommendedConfig && maxOutputTokens === undefined)) {
    return { status: "invalid", field: "maxOutputTokens" };
  }

  if (!draft.inputFormatValue.supportsText) {
    return { status: "invalid", field: "inputFormat" };
  }

  const price = parseProviderModelPriceDraft(draft.priceValue);
  if (price === null) {
    return { status: "invalid", field: "price" };
  }

  const requestControls =
    draft.requestControlsValue === undefined
      ? currentModel.config.properties?.requestControls ?? undefined
      : parseProviderModelRequestControlsDraft(draft.requestControlsValue);
  if (requestControls === null) {
    return { status: "invalid", field: "requestControls" };
  }
  const lifecycle =
    draft.lifecycleValue === undefined
      ? currentModel.config.properties?.lifecycle ?? undefined
      : parseProviderModelLifecycleDraft(draft.lifecycleValue);
  if (lifecycle === null) {
    return { status: "invalid", field: "lifecycle" };
  }

  const reasoningLevelValues = draft.reasoningLevelValuesValue.map((value) => value.trim());
  if (
    reasoningLevelValues.length === 0 ||
    reasoningLevelValues.some((value) => !value) ||
    new Set(reasoningLevelValues).size !== reasoningLevelValues.length
  ) {
    return { status: "invalid", field: "reasoningLevelValues" };
  }
  const inheritedReasoning = inherited?.optionSpecs?.reasoningLevel;
  const reasoningLevelMap = draft.reasoningLevelMapValue.trim();
  const effectiveReasoningMap = reasoningLevelMap || inheritedReasoning?.map;
  if (
    !effectiveReasoningMap ||
    new EnumOptionSpecConfig({
      values: reasoningLevelValues,
      map: effectiveReasoningMap,
    }).validateComplete(["optionSpecs", "reasoningLevel"]).length > 0
  ) {
    return { status: "invalid", field: "reasoningLevelMap" };
  }
  const effectiveEnabled = draft.enabledValue ?? currentModel.config.enabled ?? true;
  const currentEffectiveEnabled = currentModel.config.enabled ?? true;
  const effectiveProperties = {
    // System fields are not produced by editing draft; manually saved unified as edited schema to extract.
    requiresMfjsToolSchema: currentModel.config.properties?.requiresMfjsToolSchema,
    contextWindow,
    inputFormat: {
      ...currentModel.config.properties?.inputFormat,
      supportsImage: draft.inputFormatValue.supportsImage,
      supportsVideo: draft.inputFormatValue.supportsVideo,
      supportsPdf: draft.inputFormatValue.supportsPdf,
    },
    outputFormat: currentModel.config.properties?.outputFormat,
    supportsToolCall: currentModel.config.properties?.supportsToolCall,
    supportsJsonSchemaOutput:
      draft.supportsJsonSchemaOutputValue ??
      currentModel.config.properties?.supportsJsonSchemaOutput ??
      false,
    supportsNativeWebSearch:
      draft.supportsNativeWebSearchValue ??
      currentModel.config.properties?.supportsNativeWebSearch ??
      false,
    supportsMidConversationSystem:
      draft.supportsMidConversationSystemValue ??
      currentModel.config.properties?.supportsMidConversationSystem ??
      false,
    promptProfile: draft.promptProfileValue === "auto" ? undefined : draft.promptProfileValue,
    toolCalling:
      draft.toolCallingValue ===
      resolveToolCallingMode({ supportsToolCall: currentModel.config.properties?.supportsToolCall })
        ? undefined
        : draft.toolCallingValue,
    editFormat:
      draft.editFormatValue === undefined
        ? currentModel.config.properties?.editFormat
        : draft.editFormatValue === "hashline"
          ? "hashline"
          : undefined,
    toolProfile:
      draft.toolProfileValue === undefined
        ? currentModel.config.properties?.toolProfile
        : draft.toolProfileValue === "coding-agent" || draft.toolProfileValue === "bash-only"
          ? draft.toolProfileValue
          : undefined,
    anthropicRequestRules:
      draft.anthropicRequestRulesValue === undefined
        ? currentModel.config.properties?.anthropicRequestRules
        : draft.anthropicRequestRulesValue === "auto"
          ? undefined
          : draft.anthropicRequestRulesValue,
    // Reported by discovery (specs/local-model-agent-aids.md); the editor does not change it.
    memoryBytes: currentModel.config.properties?.memoryBytes,
    ollamaKeepAlive:
      draft.ollamaKeepAliveValue === undefined
        ? currentModel.config.properties?.ollamaKeepAlive
        : draft.ollamaKeepAliveValue === "none"
          ? undefined
          : draft.ollamaKeepAliveValue,
    ollamaNumCtx,
    price,
    fallbackModels:
      draft.fallbackModelsValue === undefined
        ? currentModel.config.properties?.fallbackModels
        : draft.fallbackModelsValue.length > 0
          ? draft.fallbackModelsValue.map((entry) => ({ ...entry }))
          : undefined,
    requestControls,
    lifecycle,
  };
  const personalProperties = buildPersonalProperties({
    current: currentModel.personalConfig.properties,
    inherited: inherited?.properties,
    currentEffective: currentModel.config.properties,
    effective: effectiveProperties,
  });
  // Numerical form of filling is cover; even if it is retained equal to the recommended, the empty entrance is indicating the withdrawal cover.
  if (draft.contextWindowValue.trim())
    assignMutable(personalProperties, "contextWindow", contextWindow);
  else deleteMutable(personalProperties, "contextWindow");
  // Prompt size is a personal preference with no recommended value; auto is the absent value.
  if (effectiveProperties.promptProfile === undefined)
    deleteMutable(personalProperties, "promptProfile");
  else assignMutable(personalProperties, "promptProfile", effectiveProperties.promptProfile);
  // Tool calling likewise: the model's default mode is the absent value.
  if (effectiveProperties.toolCalling === undefined)
    deleteMutable(personalProperties, "toolCalling");
  else assignMutable(personalProperties, "toolCalling", effectiveProperties.toolCalling);
  // The edit format is the user's own choice (specs/hashline-edits.md); replace is the absent value.
  if (effectiveProperties.editFormat == null) deleteMutable(personalProperties, "editFormat");
  else assignMutable(personalProperties, "editFormat", effectiveProperties.editFormat);
  // The tool profile is the user's own choice (specs/flint-model-library.md); all is the absent value.
  if (effectiveProperties.toolProfile == null) deleteMutable(personalProperties, "toolProfile");
  else assignMutable(personalProperties, "toolProfile", effectiveProperties.toolProfile);
  // Anthropic request rules are the user's own override; auto is the absent value.
  if (effectiveProperties.anthropicRequestRules == null)
    deleteMutable(personalProperties, "anthropicRequestRules");
  else
    assignMutable(personalProperties, "anthropicRequestRules", effectiveProperties.anthropicRequestRules);
  // Ollama keep-alive is the user's own choice; none is the absent value.
  if (effectiveProperties.ollamaKeepAlive == null) deleteMutable(personalProperties, "ollamaKeepAlive");
  else assignMutable(personalProperties, "ollamaKeepAlive", effectiveProperties.ollamaKeepAlive);
  if (effectiveProperties.ollamaNumCtx === undefined)
    deleteMutable(personalProperties, "ollamaNumCtx");
  else assignMutable(personalProperties, "ollamaNumCtx", effectiveProperties.ollamaNumCtx);
  // A price is the user's own value: never recommended, never guessed; no price is the absent value.
  if (effectiveProperties.price === undefined) deleteMutable(personalProperties, "price");
  else assignMutable(personalProperties, "price", effectiveProperties.price);
  // Fallback models are the user's own list; no list is the absent value.
  if (effectiveProperties.fallbackModels === undefined)
    deleteMutable(personalProperties, "fallbackModels");
  else assignMutable(personalProperties, "fallbackModels", effectiveProperties.fallbackModels);
  // Request controls and availability records are the user's own declarations
  // (specs/model-capability-lifecycle.md); none is the absent value.
  if (effectiveProperties.requestControls === undefined)
    deleteMutable(personalProperties, "requestControls");
  else assignMutable(personalProperties, "requestControls", effectiveProperties.requestControls);
  if (effectiveProperties.lifecycle === undefined) deleteMutable(personalProperties, "lifecycle");
  else assignMutable(personalProperties, "lifecycle", effectiveProperties.lifecycle);
  for (const key of [
    "supportsJsonSchemaOutput",
    "supportsNativeWebSearch",
    "supportsMidConversationSystem",
  ] as const) {
    if (draft.overriddenFieldsValue?.includes(`${key}Value`))
      assignMutable(personalProperties, key, effectiveProperties[key]);
  }
  for (const key of ["supportsImage", "supportsVideo", "supportsPdf"] as const) {
    if (
      draft.overriddenFieldsValue?.includes(`inputFormatValue.${key}`) ||
      draft.inputFormatValue[key] !== currentModel.config.properties?.inputFormat?.[key]
    ) {
      assignMutable(personalProperties, "inputFormat", {
        ...personalProperties.inputFormat,
        [key]: draft.inputFormatValue[key],
      });
    }
  }
  const sparsePersonalConfig: ModelConfigObject = {
    ...currentModel.personalConfig,
    ...resolvePersonalBoolean(
      "enabled",
      effectiveEnabled,
      currentEffectiveEnabled,
      inherited?.enabled,
      currentModel.personalConfig.enabled,
    ),
    ...(Object.keys(personalProperties).length > 0 ? { properties: personalProperties } : {}),
  };
  if (Object.keys(personalProperties).length === 0)
    deleteMutable(sparsePersonalConfig, "properties");

  const inheritedMaxOption = inherited?.optionSpecs?.maxOutputTokens;
  // Option Spec No more possess default; This input box is the only expression of the hard top limits of the model max.
  const currentEffectiveMaxOption = {
    ...currentModel.config.optionSpecs?.maxOutputTokens,
  };
  const resolvedMaxOutputSpec =
    maxOutputTokens === undefined
      ? undefined
      : {
          ...currentEffectiveMaxOption,
          max: maxOutputTokens,
        };
  const personalOptionSpecs = { ...currentModel.personalConfig.optionSpecs };
  applyPersonalReasoning({
    target: personalOptionSpecs,
    values: reasoningLevelValues,
    map: reasoningLevelMap,
    currentEffective: currentModel.config.optionSpecs?.reasoningLevel?.values ?? undefined,
    inherited: inheritedReasoning,
    currentPersonal: currentModel.personalConfig.optionSpecs?.reasoningLevel,
  });
  if (draft.overriddenFieldsValue?.includes("reasoningLevelValuesValue")) {
    personalOptionSpecs.reasoningLevel = {
      ...personalOptionSpecs.reasoningLevel,
      values: [...reasoningLevelValues],
    };
  }
  if (reasoningLevelMap)
    personalOptionSpecs.reasoningLevel = {
      ...personalOptionSpecs.reasoningLevel,
      map: reasoningLevelMap,
    };
  if (resolvedMaxOutputSpec !== undefined) {
    const currentPersonalMax = currentModel.personalConfig.optionSpecs?.maxOutputTokens;
    personalOptionSpecs.maxOutputTokens = {
      ...(currentPersonalMax?.map === undefined ? {} : { map: currentPersonalMax.map }),
      max: resolvedMaxOutputSpec.max,
    };
  } else {
    const currentPersonalMap = currentModel.personalConfig.optionSpecs?.maxOutputTokens?.map;
    if (currentPersonalMap === undefined) deleteMutable(personalOptionSpecs, "maxOutputTokens");
    else personalOptionSpecs.maxOutputTokens = { map: currentPersonalMap };
  }
  if (Object.keys(personalOptionSpecs).length > 0) {
    assignMutable(sparsePersonalConfig, "optionSpecs", personalOptionSpecs);
  } else {
    deleteMutable(sparsePersonalConfig, "optionSpecs");
  }
  const effectiveOptionSpecs = { ...currentModel.config.optionSpecs };
  effectiveOptionSpecs.reasoningLevel = {
    values: [...reasoningLevelValues],
    map: effectiveReasoningMap,
  };
  if (resolvedMaxOutputSpec !== undefined) {
    effectiveOptionSpecs.maxOutputTokens = resolvedMaxOutputSpec;
  } else if (inheritedMaxOption !== undefined) {
    effectiveOptionSpecs.maxOutputTokens = inheritedMaxOption;
  } else {
    deleteMutable(effectiveOptionSpecs, "maxOutputTokens");
  }
  const personalConfig = useRecommendedConfig
    ? sparsePersonalConfig
    : materializeEditorManagedPersonalConfig({
        current: sparsePersonalConfig,
        effective: {
          ...currentModel.config,
          enabled: effectiveEnabled,
          properties: effectiveProperties,
          optionSpecs: effectiveOptionSpecs,
        },
      });
  return {
    status: "commit",
    model: {
      ...currentModel,
      modelId,
      useRecommendedConfig,
      hasPersonalConfig: Object.keys(personalConfig).length > 0,
      personalConfig,
      config: {
        ...currentModel.config,
        enabled: effectiveEnabled,
        properties: effectiveProperties,
        optionSpecs: effectiveOptionSpecs,
      },
    },
  };
}

function preserveEnabledPersonalConfig(config: ModelConfigObject): ModelConfigObject {
  return config.enabled === undefined ? {} : { enabled: config.enabled };
}

function materializeEditorManagedPersonalConfig({
  current,
  effective,
}: {
  current: ModelConfigObject;
  effective: ModelConfigObject;
}): ModelConfigObject {
  // enabled It is managed separately by the model list lines and is not materialized or deleted according to the ”follow the recommended configuration” mode.
  // Only extract edited sheets; hidden requests must be displayed from the current identity rules and cannot be frozen by the old model draft.
  // Tool calling is not edited here: keep a value discovery saved, and never freeze the recommended one.
  const { supportsToolCall: _effectiveToolCall, ...properties } = effective.properties ?? {};
  const savedToolCall = current.properties?.supportsToolCall;
  return extractManualModelConfig({
    ...preserveEnabledPersonalConfig(current),
    properties: savedToolCall == null ? properties : { ...properties, supportsToolCall: savedToolCall },
    optionSpecs: effective.optionSpecs,
  });
}

function resolvePersonalBoolean<K extends string>(
  key: K,
  value: boolean,
  currentEffective: boolean,
  inherited: unknown,
  currentPersonal: boolean | null | undefined,
) {
  // Untouched controls must retain existing discontinuity Overlay, Not because Effective Writing the value by empty false.
  if (value === currentEffective) {
    return currentPersonal === undefined || currentPersonal === null
      ? {}
      : ({ [key]: currentPersonal } as Record<K, boolean>);
  }
  return inherited === value ? {} : ({ [key]: value } as Record<K, boolean>);
}

function buildPersonalProperties({
  current,
  inherited,
  currentEffective,
  effective,
}: {
  current: ModelConfigObject["properties"];
  inherited: ModelConfigObject["properties"];
  currentEffective: ModelConfigObject["properties"];
  effective: NonNullable<ModelConfigObject["properties"]>;
}): NonNullable<ModelConfigObject["properties"]> {
  const result: Record<string, unknown> = { ...current };
  applySparseLeaf(result, "contextWindow", effective.contextWindow, inherited?.contextWindow);
  for (const key of [
    "supportsJsonSchemaOutput",
    "supportsNativeWebSearch",
    "supportsMidConversationSystem",
  ] as const) {
    applyInteractiveSparseLeaf(
      result,
      key,
      effective[key],
      currentEffective?.[key],
      inherited?.[key],
    );
  }
  const input = { ...current?.inputFormat } as Record<string, unknown>;
  applyInteractiveSparseLeaf(
    input,
    "supportsImage",
    effective.inputFormat?.supportsImage,
    currentEffective?.inputFormat?.supportsImage,
    inherited?.inputFormat?.supportsImage,
  );
  applyInteractiveSparseLeaf(
    input,
    "supportsVideo",
    effective.inputFormat?.supportsVideo,
    currentEffective?.inputFormat?.supportsVideo,
    inherited?.inputFormat?.supportsVideo,
  );
  if (Object.keys(input).length > 0) result.inputFormat = input;
  else delete result.inputFormat;
  return result as NonNullable<ModelConfigObject["properties"]>;
}

function applyInteractiveSparseLeaf(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
  currentEffective: unknown,
  inherited: unknown,
) {
  if (value === currentEffective) return;
  applySparseLeaf(target, key, value, inherited);
}

function applySparseLeaf(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
  inherited: unknown,
) {
  if (value === inherited) delete target[key];
  else target[key] = value;
}

function applyPersonalReasoning({
  target,
  values,
  map,
  currentEffective,
  inherited,
  currentPersonal,
}: {
  target: Record<string, unknown>;
  values: readonly string[];
  map: string;
  currentEffective: readonly string[] | undefined;
  inherited: NonNullable<ModelConfigObject["optionSpecs"]>["reasoningLevel"] | undefined;
  currentPersonal: NonNullable<ModelConfigObject["optionSpecs"]>["reasoningLevel"] | undefined;
}) {
  const next = { ...currentPersonal };
  if (!arraysEqual(values, currentEffective)) {
    if (arraysEqual(values, inherited?.values)) deleteMutable(next, "values");
    else assignMutable(next, "values", [...values]);
  }
  if (!map || map === inherited?.map) deleteMutable(next, "map");
  else assignMutable(next, "map", map);
  if (Object.keys(next).length === 0) delete target.reasoningLevel;
  else target.reasoningLevel = next;
}

function arraysEqual(
  left: readonly string[] | null | undefined,
  right: readonly string[] | null | undefined,
) {
  if (left === right) return true;
  if ((left?.length ?? 0) === 0 && (right?.length ?? 0) === 0) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

function assignMutable(target: object, key: PropertyKey, value: unknown) {
  (target as Record<PropertyKey, unknown>)[key] = value;
}

function deleteMutable(target: object, key: PropertyKey) {
  delete (target as Record<PropertyKey, unknown>)[key];
}
