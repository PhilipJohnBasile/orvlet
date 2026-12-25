import { z } from "zod";
import { compileModelOptionMap } from "@orvlet/model-option-map";
import { sparseShape } from "./config-schema.js";

function optionMapSchema(variableName: "reasoningLevel" | "maxOutputTokens") {
  return z
    .string()
    .min(1)
    .superRefine((source, context) => {
      try {
        compileModelOptionMap(source, variableName);
      } catch (error) {
        context.addIssue({
          code: "custom",
          message: error instanceof Error ? error.message : "Option map cannot be compiled",
        });
      }
    });
}

export const completeEnumOptionSpecDataSchema = z
  .object({
    /** The intensity is literally ranged from low to high; the first is to assist the calling of the minimum open archives. */
    values: z
      .array(
        z
          .string()
          .refine((value) => value.trim().length > 0, "reasoningLevel.values It must be an empty string"),
      )
      .min(1, "reasoningLevel.values must not be empty")
      .refine((values) => new Set(values).size === values.length, "reasoningLevel.values cannot be repeated")
      .readonly(),
    map: optionMapSchema("reasoningLevel"),
  })
  .strict();

export const completeLimitOptionSpecDataSchema = z
  .object({
    max: z.number().int().positive(),
    map: optionMapSchema("maxOutputTokens"),
  })
  .strict();

export const enumOptionSpecDataSchema = z
  .object(sparseShape(completeEnumOptionSpecDataSchema.shape))
  .strict();
export const limitOptionSpecDataSchema = z
  .object(sparseShape(completeLimitOptionSpecDataSchema.shape))
  .strict();

export const completeModelInputFormatDataSchema = z
  .object({
    supportsText: z.boolean(),
    supportsImage: z.boolean(),
    supportsVideo: z.boolean(),
    supportsAudio: z.boolean(),
    supportsPdf: z.boolean(),
  })
  .strict();
export const completeModelOutputFormatDataSchema = z.object({ supportsText: z.boolean() }).strict();
export const modelInputFormatDataSchema = z
  .object(sparseShape(completeModelInputFormatDataSchema.shape))
  .strict();
export const modelOutputFormatDataSchema = z
  .object(sparseShape(completeModelOutputFormatDataSchema.shape))
  .strict();

export const PROMPT_PROFILE_PREFERENCES = ["auto", "full", "compact"] as const;
export const promptProfilePreferenceSchema = z.enum(PROMPT_PROFILE_PREFERENCES);
export type PromptProfilePreference = z.infer<typeof promptProfilePreferenceSchema>;
/**
 * The profile a request actually uses once `auto` is resolved. `minimal` is never stored: Auto
 * selects it for context windows of 8,192 tokens or less (specs/provider-neutral-models.md
 * "Prompt size").
 */
export type PromptProfile = Exclude<PromptProfilePreference, "auto"> | "minimal";

/**
 * How the agent edits files for this model (specs/hashline-edits.md): `replace` (Edit's exact text,
 * the default when absent) or `hashline` (Read shows line anchors and HashlineEdit is offered).
 */
export const EDIT_FORMATS = ["replace", "hashline"] as const;
export const editFormatSchema = z.enum(EDIT_FORMATS);
export type EditFormat = z.infer<typeof editFormatSchema>;

/**
 * Which tool schemas the agent sends with this model (ledger row 2134, specs/flint-model-library.md
 * "Coding-agent tool profile"): `all` (the default when absent: the prompt size profile decides) or
 * `coding-agent`, which sends only the shell, file read/write/edit and file/text search tools, or
 * `bash-only` (ledger row 1983, specs/harness-tool-profile-row1983.md), which sends the shell alone.
 */
export const TOOL_PROFILES = ["all", "coding-agent", "bash-only"] as const;
export const toolProfileSchema = z.enum(TOOL_PROFILES);
export type ToolProfile = z.infer<typeof toolProfileSchema>;

/** True when the model's properties choose the coding-agent tool profile. */
export function usesCodingAgentToolProfile(
  properties: { readonly toolProfile?: ToolProfile | null } | null | undefined,
): boolean {
  return properties?.toolProfile === "coding-agent";
}

/** True when the model's properties choose the bash-only tool profile (shell is the whole action space). */
export function usesBashOnlyToolProfile(
  properties: { readonly toolProfile?: ToolProfile | null } | null | undefined,
): boolean {
  return properties?.toolProfile === "bash-only";
}

/** Local models with a context window this small default to the bash-only tool profile. */
export const SMALL_LOCAL_MODEL_BASH_ONLY_MAX_CONTEXT_WINDOW = 8_192;

/** The tool profile a newly discovered model starts with; undefined keeps the all-tools default. */
export function defaultToolProfileForDiscoveredModel(input: {
  readonly localEndpoint: boolean;
  readonly contextWindow?: number | undefined;
}): ToolProfile | undefined {
  return input.localEndpoint &&
    input.contextWindow !== undefined &&
    input.contextWindow <= SMALL_LOCAL_MODEL_BASH_ONLY_MAX_CONTEXT_WINDOW
    ? "bash-only"
    : undefined;
}

/** True when the model's properties choose hashline edits. */
export function usesHashlineEdits(properties: { readonly editFormat?: EditFormat | null } | null | undefined): boolean {
  return properties?.editFormat === "hashline";
}

/**
 * Anthropic request rules (specs/anthropic-5x-compatibility.md): `auto` (the absent value) decides
 * from the model id, `5x` always applies the Claude 5.x rules, `earlier` never does.
 */
export const ANTHROPIC_REQUEST_RULES_PREFERENCES = ["auto", "5x", "earlier"] as const;
export const anthropicRequestRulesPreferenceSchema = z.enum(ANTHROPIC_REQUEST_RULES_PREFERENCES);
export type AnthropicRequestRulesPreference = z.infer<typeof anthropicRequestRulesPreferenceSchema>;
export type AnthropicRequestRules = Exclude<AnthropicRequestRulesPreference, "auto">;

/**
 * The Auto rule's model ids: `claude-` + fable, mythos, opus or sonnet + `-5` + `.` or `-` + a
 * point release of one or two digits (1-99) not followed by another digit, or the `-latest` alias of
 * those families. Matches `claude-opus-5-5`, `anthropic/claude-sonnet-5.5`,
 * `us.anthropic.claude-fable-5-1-v1:0` and `claude-opus-5-5@20260922`; never `claude-opus-5`,
 * `claude-fable-5`, a dated `claude-opus-5-20260401` or any 4.x model.
 */
const CLAUDE_5X_POINT_RELEASE =
  /claude-(?:(?:fable|mythos|opus|sonnet)-5[.-][1-9]\d?(?!\d)|(?:fable|mythos|opus|sonnet)-latest\b)/i;

/**
 * Whether requests to this model follow the Claude 5.x request rules. An explicit choice wins; Auto
 * needs a matching model id served from outside this Mac and the local network (a local model named
 * after Claude is not Claude).
 */
export function resolveAnthropicRequestRules(input: {
  readonly preference?: AnthropicRequestRulesPreference | null;
  readonly modelId: string;
  /** True when the provider's base URL is on this Mac or the local network. */
  readonly localEndpoint?: boolean;
}): AnthropicRequestRules {
  if (input.preference === "5x" || input.preference === "earlier") return input.preference;
  if (input.localEndpoint === true) return "earlier";
  return CLAUDE_5X_POINT_RELEASE.test(input.modelId) ? "5x" : "earlier";
}

/**
 * Whether a model under the 5.x rules runs the prefix check on replayed thinking. Claude Mythos 5.1
 * does not (specs/anthropic-5x-compatibility.md).
 */
export function anthropicModelBindsThinkingToHistory(modelId: string): boolean {
  return !/claude-mythos-/i.test(modelId);
}

/** How a model calls tools (specs/local-model-agent-aids.md "Tool calling"). */
export const TOOL_CALLING_MODES = ["native", "text", "off"] as const;
export const toolCallingModeSchema = z.enum(TOOL_CALLING_MODES);
export type ToolCallingMode = z.infer<typeof toolCallingModeSchema>;

/**
 * The tool calling mode a model's requests use: an explicit choice wins; otherwise Native when the
 * model's effective tool calling is true and Text when it is not. Off is only ever explicit.
 */
export function resolveToolCallingMode(input: {
  readonly preference?: ToolCallingMode | null;
  readonly supportsToolCall?: boolean | null;
}): ToolCallingMode {
  if (input.preference === "native" || input.preference === "text" || input.preference === "off") {
    return input.preference;
  }
  // A model without native tool calling still works as an agent through the text shim.
  return input.supportsToolCall === true ? "native" : "text";
}

/** A price per one million tokens, in US dollars. */
const pricePerMillionTokensSchema = z.number().finite().nonnegative().max(1_000_000);

/**
 * The user's own per-model price (specs/model-cost-and-budgets.md). Every field is optional; a
 * price with no field set means the model has no price. Orvlet never ships or fetches prices.
 */
export const modelPriceDataSchema = z
  .object({
    inputPerMillion: pricePerMillionTokensSchema.optional(),
    outputPerMillion: pricePerMillionTokensSchema.optional(),
    cachedInputPerMillion: pricePerMillionTokensSchema.optional(),
    /** Price of tokens written to the provider's prompt cache (row 3118); defaults to the input price. */
    cacheWritePerMillion: pricePerMillionTokensSchema.optional(),
  })
  .strict();
export type ModelPriceData = z.infer<typeof modelPriceDataSchema>;

/** Longest fallback list a model may name (specs/provider-neutral-models.md "Model fallback"). */
export const MAX_FALLBACK_MODELS = 3;

/** One entry of a model's fallback list: another configured model, by provider and model id. */
export const fallbackModelRefSchema = z
  .object({
    providerId: z.string().trim().min(1),
    modelId: z.string().trim().min(1),
  })
  .strict();
export type FallbackModelRef = z.infer<typeof fallbackModelRefSchema>;

/**
 * The models a turn switches to, in order, when this model is rate limited, out of quota,
 * overloaded or failing on the server side. Absent means no fallback.
 */
export const fallbackModelsSchema = z
  .array(fallbackModelRefSchema)
  .max(MAX_FALLBACK_MODELS)
  .refine(
    (entries) =>
      new Set(entries.map((entry) => JSON.stringify([entry.providerId, entry.modelId]))).size ===
      entries.length,
    "fallbackModels cannot list a model twice",
  );

/**
 * A candidate model that takes a small share of this model's turns (specs/provider-neutral-models.md
 * "Candidate canary", row 2661). Repeated failures take it out of use automatically. Absent means none.
 */
export const canaryModelSchema = fallbackModelRefSchema
  .extend({ percent: z.number().int().min(1).max(50) })
  .strict();
export type CanaryModelRef = z.infer<typeof canaryModelSchema>;

/** Speeds (service tiers) a request option or a model declaration can name. */
export const REQUEST_SERVICE_TIERS = ["priority", "default", "flex", "ultrafast"] as const;
export type RequestServiceTier = (typeof REQUEST_SERVICE_TIERS)[number];
/** Image detail values a request option or a model declaration can name. */
export const IMAGE_DETAIL_LEVELS = ["auto", "low", "high", "original"] as const;
export type ImageDetailLevel = (typeof IMAGE_DETAIL_LEVELS)[number];
/**
 * Native tool items a model declaration can name (specs/model-capability-lifecycle.md "Tools on
 * the wire"): OpenAI Responses `apply_patch` and `shell` tools, which carry Orvlet's ApplyPatch and
 * Bash tools as `apply_patch_call`/`shell_call` items instead of JSON function calls.
 */
export const MODEL_NATIVE_TOOLS = ["apply_patch", "shell"] as const;
export type ModelNativeTool = (typeof MODEL_NATIVE_TOOLS)[number];

function uniqueList<T extends readonly [string, ...string[]]>(values: T) {
  return z
    .array(z.enum(values))
    .max(values.length)
    .refine((entries) => new Set(entries).size === entries.length, "Values cannot be repeated");
}

/**
 * Request controls this model accepts on its provider (specs/model-capability-lifecycle.md). Every
 * field is optional: absent means not declared, and the provider's API format decides alone.
 */
export const modelRequestControlsSchema = z
  .object({
    serviceTiers: uniqueList(REQUEST_SERVICE_TIERS).optional(),
    verbosity: z.boolean().optional(),
    reasoningSummary: z.boolean().optional(),
    imageDetail: uniqueList(IMAGE_DETAIL_LEVELS).optional(),
    /** This model's prompt cache retention; overrides the provider's choice (specs/prompt-cache-ttl-row2695.md). */
    promptCacheRetention: z.enum(["standard", "extended"]).optional(),
    /** true: ApplyPatch is sent as a custom tool whose plain-text input follows a Lark grammar. */
    customTools: z.boolean().optional(),
    /** Native tool items the model accepts on this provider; absent or empty: none. */
    nativeTools: uniqueList(MODEL_NATIVE_TOOLS).optional(),
  })
  .strict();
export type ModelRequestControls = z.infer<typeof modelRequestControlsSchema>;

/** Where a model is offered (specs/model-capability-lifecycle.md "Surfaces"). */
export const MODEL_SURFACES = ["api", "cloud-marketplace", "chatgpt", "local"] as const;
export type ModelSurface = (typeof MODEL_SURFACES)[number];
export const MODEL_LIFECYCLE_STAGES = ["planned", "preview", "current", "deprecated", "retired"] as const;
export type ModelLifecycleStage = (typeof MODEL_LIFECYCLE_STAGES)[number];
export const MODEL_LIFECYCLE_MAX_RECORDS = 8;
export const MODEL_LIFECYCLE_NOTE_MAX_LENGTH = 500;

/** A calendar date `YYYY-MM-DD` that exists. */
export const isoCalendarDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/u, "Use a date such as 2026-11-01")
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, "Use a date such as 2026-11-01");

/** What the user knows about a model's availability on one surface; never fetched or shipped. */
export const modelLifecycleRecordSchema = z
  .object({
    surface: z.enum(MODEL_SURFACES),
    stage: z.enum(MODEL_LIFECYCLE_STAGES),
    date: isoCalendarDateSchema.optional(),
    restricted: z.boolean().optional(),
    source: z
      .string()
      .max(2048)
      .url()
      .refine((value) => value.startsWith("https://"), "Use an https:// address")
      .optional(),
    note: z.string().trim().min(1).max(MODEL_LIFECYCLE_NOTE_MAX_LENGTH).optional(),
    /**
     * The day access through a trial, credits, a promotion or a partnership ends on this surface;
     * from that day the record reads "Access ended" whatever its stage.
     */
    accessEnds: isoCalendarDateSchema.optional(),
  })
  .strict();
export type ModelLifecycleRecord = z.infer<typeof modelLifecycleRecordSchema>;

export const modelLifecycleSchema = z
  .array(modelLifecycleRecordSchema)
  .max(MODEL_LIFECYCLE_MAX_RECORDS)
  .refine(
    (records) => new Set(records.map((record) => record.surface)).size === records.length,
    "A model has at most one availability record per surface",
  );

/** Keep-alive choices for an Ollama model during agent sessions. */
export const OLLAMA_KEEP_ALIVE_VALUES = ["30m", "2h", "-1"] as const;
export const ollamaKeepAliveSchema = z.enum(OLLAMA_KEEP_ALIVE_VALUES);
export type OllamaKeepAlive = z.infer<typeof ollamaKeepAliveSchema>;

export const completeModelPropertiesDataSchema = z
  .object({
    requiresMfjsToolSchema: z.boolean(),
    contextWindow: z.number().int().positive(),
    inputFormat: completeModelInputFormatDataSchema,
    outputFormat: completeModelOutputFormatDataSchema,
    supportsToolCall: z.boolean(),
    supportsJsonSchemaOutput: z.boolean(),
    supportsNativeWebSearch: z.boolean(),
    supportsMidConversationSystem: z.boolean(),
    /** Prompt size preference (specs/provider-neutral-models.md "Prompt size"); absent means auto. */
    promptProfile: promptProfilePreferenceSchema.optional(),
    /** Tool calling mode (specs/local-model-agent-aids.md); absent means the default for supportsToolCall. */
    toolCalling: toolCallingModeSchema.optional(),
    /** Edit format (specs/hashline-edits.md); absent means replace (Edit only). */
    editFormat: editFormatSchema.optional(),
    /** Tool profile (specs/flint-model-library.md); absent means all tools the prompt size allows. */
    toolProfile: toolProfileSchema.optional(),
    /** The model accepts original-detail images (specs/view-image-original-detail.md); absent means no. */
    originalImageDetail: z.boolean().optional(),
    /** Opt-in preserved thinking across multi-turn tool loops (`thinking.clear_thinking: false`); absent means off. */
    preservedThinking: z.boolean().optional(),
    /** Anthropic request rules (specs/anthropic-5x-compatibility.md); absent means auto. */
    anthropicRequestRules: anthropicRequestRulesPreferenceSchema.optional(),
    /** Memory the model needs when loaded on this Mac, as reported by discovery; absent means unknown. */
    memoryBytes: z.number().int().positive().optional(),
    /**
     * Ollama keep-alive sent before each request to this model (specs/local-model-agent-aids.md
     * "Ollama keep-alive for agent sessions"); absent sends nothing extra.
     */
    ollamaKeepAlive: ollamaKeepAliveSchema.optional(),
    /** Context length for local native Ollama chat requests; absent keeps Ollama's server default. */
    ollamaNumCtx: z
      .number()
      .int()
      .positive()
      .refine(Number.isSafeInteger, "ollamaNumCtx must be a positive safe integer")
      .optional(),
    /** User-entered price (specs/model-cost-and-budgets.md); absent means no price. */
    price: modelPriceDataSchema.optional(),
    /** Ordered fallback models (specs/provider-neutral-models.md "Model fallback"); absent means none. */
    fallbackModels: fallbackModelsSchema.optional(),
    /** Candidate model that takes a small share of turns with automatic rollback (row 2661); absent means none. */
    canaryModel: canaryModelSchema.optional(),
    /** Controls the model accepts on this provider (specs/model-capability-lifecycle.md); absent means not declared. */
    requestControls: modelRequestControlsSchema.optional(),
    /** Availability records per surface (specs/model-capability-lifecycle.md); absent means none. */
    lifecycle: modelLifecycleSchema.optional(),
    /**
     * Upstream serving reported by discovery (Ollama `remote_model`/`remote_host`,
     * specs/provider-neutral-models.md); `host` is a hostname only. Absent means the model is
     * not reported as served by another host.
     */
    remoteServing: z
      .object({
        model: z.string().trim().min(1).max(200).optional(),
        host: z.string().trim().min(1).max(253).optional(),
      })
      .strict()
      .refine(
        (value) => value.model !== undefined || value.host !== undefined,
        "remoteServing names a model or a host",
      )
      .optional(),
  })
  .strict();
export const modelPropertiesDataSchema = z
  .object({
    ...sparseShape(completeModelPropertiesDataSchema.shape),
    inputFormat: modelInputFormatDataSchema.nullable().optional(),
    outputFormat: modelOutputFormatDataSchema.nullable().optional(),
  })
  .strict();

export const completeModelOptionSpecsDataSchema = z
  .object({
    reasoningLevel: completeEnumOptionSpecDataSchema,
    maxOutputTokens: completeLimitOptionSpecDataSchema,
  })
  .strict();
export const modelOptionSpecsDataSchema = z
  .object({
    ...sparseShape(completeModelOptionSpecsDataSchema.shape),
    reasoningLevel: enumOptionSpecDataSchema.nullable().optional(),
    maxOutputTokens: limitOptionSpecDataSchema.nullable().optional(),
  })
  .strict();

export const completeModelConfigDataSchema = z
  .object({
    enabled: z.boolean(),
    properties: completeModelPropertiesDataSchema,
    optionSpecs: completeModelOptionSpecsDataSchema,
  })
  .strict();
export const modelConfigDataSchema = z
  .object({
    ...sparseShape(completeModelConfigDataSchema.shape),
    properties: modelPropertiesDataSchema.nullable().optional(),
    optionSpecs: modelOptionSpecsDataSchema.nullable().optional(),
  })
  .strict();

// Inter-level data sharing only contracts; Provider The behavior and IO Not entering the public Schema.
export type ModelInputFormatData = z.infer<typeof completeModelInputFormatDataSchema>;
export type ModelOutputFormatData = z.infer<typeof completeModelOutputFormatDataSchema>;
export type ModelPropertiesData = z.infer<typeof completeModelPropertiesDataSchema>;
export type EnumOptionSpecData = z.infer<typeof completeEnumOptionSpecDataSchema>;
export type LimitOptionSpecData = z.infer<typeof completeLimitOptionSpecDataSchema>;
export type ModelOptionSpecsData = z.infer<typeof completeModelOptionSpecsDataSchema>;
