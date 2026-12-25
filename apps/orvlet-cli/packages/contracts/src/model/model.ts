import type {
  JsonSchema,
  ModelInputMessage,
  ModelId,
  ModelProviderId,
  ModelStreamEvent,
  ModelTextResult,
  ModelToolChoice,
  ModelToolContract,
} from "./index.js";
import { modelSelectionSchema, type ModelSelection } from "@orvlet/shared/model-selection";
import type { OrvletContextAdmissionResult } from "@orvlet/shared/orvlet-engine";
import type {
  ModelPropertiesData,
  ModelOptionSpecsData,
  PromptProfile,
  ToolCallingMode,
} from "@orvlet/shared/model-config";

export type { PromptProfile, ToolCallingMode } from "@orvlet/shared/model-config";

export type { ModelSelection } from "@orvlet/shared/model-selection";

// Keep only the CLI public type names; fields come from the same data schema, not copied from the Provider definition.
export type {
  ModelInputFormatData as ModelInputFormat,
  ModelOutputFormatData as ModelOutputFormat,
  EnumOptionSpecData as EnumOptionSpec,
  LimitOptionSpecData as LimitOptionSpec,
} from "@orvlet/shared/model-config";
export type ModelOptionSpecs = ModelOptionSpecsData;
export type ModelProperties = ModelPropertiesData;
export type ModelPropertiesInput = ModelProperties;

export interface ModelOptions {
  reasoningLevel?: string;
  maxOutputTokens?: number;
}

export interface ModelRequest {
  messages: ModelInputMessage[];
  tools?: ModelToolContract[];
  /**
   * Tool choice; absent means auto. A forced choice (`required`, a named tool) is sent as `auto`
   * with an instruction and one validated retry to models that reject forced tool use
   * (specs/anthropic-5x-compatibility.md).
   */
  toolChoice?: ModelToolChoice;
  responseJsonSchema?: JsonSchema;
  options?: ModelOptions;
  /**
   * Sampling temperature for this one request (0 asks for greedy decoding). Absent keeps the
   * model's own default sampling. Used by single-answer auxiliary requests such as screenshot
   * grounding (specs/computer-use-local-grounding-v153-row-1413.md).
   */
  temperature?: number;
  /** Nucleus sampling for this one request; absent keeps the model's own default. */
  topP?: number;
  /** Top-k sampling for this one request; absent keeps the model's own default. */
  topK?: number;
  abortSignal?: AbortSignal;
}

/** Refresh the actual serving window and request safe growth before compaction. */
export interface ModelContextAdmissionRequest {
  requiredContextTokens: number;
  abortSignal?: AbortSignal;
}
export type ModelContextAdmission = (request: ModelContextAdmissionRequest) => Promise<OrvletContextAdmissionResult>;

/** Exact native token count preflight (e.g. Apple Foundation Models `/v1/token_count`) for high-pressure small-window turns. */
export interface ModelInputTokenCountRequest {
  messages: ModelInputMessage[];
  tools?: ModelToolContract[];
  abortSignal?: AbortSignal;
}
export interface ModelInputTokenCountResult {
  tokenCount: number;
  contextSize: number;
  availableResponseTokens: number;
}
export type ModelInputTokenCount = (
  request: ModelInputTokenCountRequest,
) => Promise<ModelInputTokenCountResult | undefined>;

// The first stage completes the unification of the Provider SDK results and streaming fields;
// The old names are kept for adapter compatibility boundaries; business calls should use the following two names uniformly.
export type ModelResult = ModelTextResult;
export type ModelEvent = ModelStreamEvent;

/**
 * Hosted Responses tools the user explicitly selected for this model's provider
 * (specs/openai-responses-hosted-tools.md). Present only for an `openai-responses` provider with at
 * least one selection; each field is consent for that tool and the only scope it may use.
 */
export interface HostedToolsGrant {
  readonly webSearch?: boolean;
  readonly fileSearch?: { readonly vectorStoreIds: readonly string[] };
  readonly codeInterpreter?: { readonly fileIds?: readonly string[] };
  readonly imageGeneration?: boolean;
  readonly background?: boolean;
}

export interface Model {
  readonly providerId: ModelProviderId;
  readonly modelId: ModelId;
  readonly displayName?: string;
  readonly properties: ModelProperties;
  readonly optionSpecs: ModelOptionSpecs;
  readonly options: ModelOptions;
  /**
   * Resolved prompt size for requests to this model (specs/provider-neutral-models.md
   * "Prompt size"). Absent means full.
   */
  readonly promptProfile?: PromptProfile;
  /**
   * Resolved tool calling mode (specs/local-model-agent-aids.md "Tool calling"). Absent means
   * native when the model supports tool calls.
   */
  readonly toolCalling?: ToolCallingMode;
  /** True when the provider's base URL is on this Mac or the local network. */
  readonly localEndpoint?: boolean;
  /**
   * True when the provider's base URL is a loopback address, so the model runs on this Mac and
   * uses its memory (specs/local-model-agent-aids.md "Memory admission for local subagents").
   */
  readonly loopbackEndpoint?: boolean;
  /**
   * The provider's Parallel requests limit (specs/local-model-agent-aids.md "Parallel request
   * slots"); absent means no limit.
   */
  readonly parallelRequestLimit?: number;
  /**
   * True when the model takes deferred tools declared with `deferLoading` and activated by
   * tool-addition history entries (specs/anthropic-5x-compatibility.md "Deferred tools").
   */
  readonly deferredToolActivation?: boolean;
  /**
   * True for Anthropic Messages models where reasoning-only or whitespace-only assistant messages
   * must be dropped before mid-conversation system message placement (row 3321).
   */
  readonly dropReasoningOnlyOrBlankAssistants?: boolean;
  /** Explicitly selected hosted Responses tools (specs/openai-responses-hosted-tools.md). */
  readonly hostedTools?: HostedToolsGrant;

  /** Present only when the provider supports authenticated automatic context admission. */
  readonly admitContext?: ModelContextAdmission;
  /** Present only when the provider exposes an exact native input token counter (e.g. Apple FM `/v1/token_count`). */
  readonly countInputTokens?: ModelInputTokenCount;

  bind(options?: ModelOptions): Model;
  generateText(request: ModelRequest): Promise<ModelResult>;
  streamText(request: ModelRequest): AsyncIterable<ModelEvent>;
}

/** Current valid ModelSelection values; old database formats are converted only during version migration, never on normal reads. */
export function parseModelSelectionValue(value: unknown): ModelSelection | undefined {
  const parsed = modelSelectionSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
