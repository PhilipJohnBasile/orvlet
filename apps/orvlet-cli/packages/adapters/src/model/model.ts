import { nearestReasoningLevel } from "./nearest-reasoning-level.js";
import {
  ModelErrorCode,
  ModelFailureReason,
  ModelProtocolError,
  type Model,
  type ModelEvent,
  type ModelOptionSpecs,
  type ModelOptions,
  type ModelProperties,
  type ModelPropertiesInput,
  type ModelId,
  type ModelProviderId,
  type ModelRequest,
  type ModelResult,
  type PromptProfile,
  type ToolCallingMode,
  type ModelContextAdmission,
  type ModelInputTokenCount,
  type HostedToolsGrant,
} from "@orvlet/contracts";
import { resolveToolCallingMode } from "@orvlet/shared/model-config";
import { withTextToolCalls } from "./text-tool-call-executor.js";

export interface ModelExecutionRequest extends Omit<ModelRequest, "options"> {
  options: Required<ModelOptions>;
}

export interface ModelExecutor {
  generateText(request: ModelExecutionRequest): Promise<ModelResult>;
  streamText(request: ModelExecutionRequest): AsyncIterable<ModelEvent>;
}

export interface CreateModelOptions {
  providerId: ModelProviderId;
  modelId: ModelId;
  displayName?: string;
  properties: ModelPropertiesInput;
  optionSpecs: ModelOptionSpecs;
  options?: ModelOptions;
  promptProfile?: PromptProfile;
  /** Resolved tool calling mode; absent resolves from `properties` (specs/local-model-agent-aids.md). */
  toolCalling?: ToolCallingMode;
  localEndpoint?: boolean;
  loopbackEndpoint?: boolean;
  parallelRequestLimit?: number;
  /** Deferred tools with tool-addition entries (specs/anthropic-5x-compatibility.md "Deferred tools"). */
  deferredToolActivation?: boolean;
  /** True for Anthropic Messages models where blank/reasoning-only assistants are dropped before MCS placement. */
  dropReasoningOnlyOrBlankAssistants?: boolean;
  /** Explicitly selected hosted Responses tools (specs/openai-responses-hosted-tools.md). */
  hostedTools?: HostedToolsGrant;
  admitContext?: ModelContextAdmission;
  countInputTokens?: ModelInputTokenCount;
  executor: ModelExecutor;
}

export function createModel(input: CreateModelOptions): Model {
  return new ExecutableModel(input);
}

class ExecutableModel implements Model {
  readonly providerId: ModelProviderId;
  readonly modelId: ModelId;
  readonly displayName?: string;
  readonly properties: ModelProperties;
  readonly optionSpecs: ModelOptionSpecs;
  readonly options: ModelOptions;
  readonly promptProfile?: PromptProfile;
  readonly toolCalling: ToolCallingMode;
  readonly localEndpoint?: boolean;
  readonly loopbackEndpoint?: boolean;
  readonly parallelRequestLimit?: number;
  readonly deferredToolActivation?: boolean;
  readonly dropReasoningOnlyOrBlankAssistants?: boolean;
  readonly hostedTools?: HostedToolsGrant;
  readonly admitContext?: ModelContextAdmission;
  readonly countInputTokens?: ModelInputTokenCount;
  private readonly executor: ModelExecutor;
  /** The executor as given; `executor` wraps it with the text shim in Text mode. */
  private readonly baseExecutor: ModelExecutor;

  constructor(input: CreateModelOptions) {
    this.providerId = input.providerId;
    this.modelId = input.modelId;
    this.displayName = input.displayName;
    this.properties = Object.freeze({ ...input.properties });
    this.optionSpecs = freezeOptionSpecs(input.optionSpecs);
    this.options = Object.freeze(validatePartialOptions(this.optionSpecs, input.options ?? {}));
    if (input.promptProfile !== undefined) this.promptProfile = input.promptProfile;
    if (input.localEndpoint !== undefined) this.localEndpoint = input.localEndpoint;
    if (input.loopbackEndpoint !== undefined) this.loopbackEndpoint = input.loopbackEndpoint;
    if (input.parallelRequestLimit !== undefined) this.parallelRequestLimit = input.parallelRequestLimit;
    if (input.deferredToolActivation === true) this.deferredToolActivation = true;
    if (input.dropReasoningOnlyOrBlankAssistants === true) this.dropReasoningOnlyOrBlankAssistants = true;
    if (input.hostedTools) this.hostedTools = input.hostedTools;
    if (input.admitContext) this.admitContext = input.admitContext;
    if (input.countInputTokens) this.countInputTokens = input.countInputTokens;
    this.toolCalling =
      input.toolCalling ??
      resolveToolCallingMode({
        preference: input.properties.toolCalling,
        supportsToolCall: input.properties.supportsToolCall,
      });
    this.baseExecutor = input.executor;
    this.executor =
      this.toolCalling === "text" ? withTextToolCalls(input.executor) : input.executor;
  }

  bind(options?: ModelOptions): Model {
    if (!options || Object.keys(options).length === 0) return this;
    return new ExecutableModel({
      providerId: this.providerId,
      modelId: this.modelId,
      displayName: this.displayName,
      properties: this.properties,
      optionSpecs: this.optionSpecs,
      options: { ...this.options, ...options },
      ...(this.promptProfile === undefined ? {} : { promptProfile: this.promptProfile }),
      toolCalling: this.toolCalling,
      ...(this.localEndpoint === undefined ? {} : { localEndpoint: this.localEndpoint }),
      ...(this.loopbackEndpoint === undefined
        ? {}
        : { loopbackEndpoint: this.loopbackEndpoint }),
      ...(this.parallelRequestLimit === undefined
        ? {}
        : { parallelRequestLimit: this.parallelRequestLimit }),
      ...(this.deferredToolActivation ? { deferredToolActivation: true } : {}),
      ...(this.dropReasoningOnlyOrBlankAssistants ? { dropReasoningOnlyOrBlankAssistants: true } : {}),
      ...(this.hostedTools ? { hostedTools: this.hostedTools } : {}),
      ...(this.admitContext ? { admitContext: this.admitContext } : {}),
      ...(this.countInputTokens ? { countInputTokens: this.countInputTokens } : {}),
      executor: this.baseExecutor,
    });
  }

  async generateText(request: ModelRequest): Promise<ModelResult> {
    return this.executor.generateText(this.prepareRequest(request));
  }

  streamText(request: ModelRequest): AsyncIterable<ModelEvent> {
    const prepared = this.prepareRequest(request);
    return this.executor.streamText(prepared);
  }

  private prepareRequest(request: ModelRequest): ModelExecutionRequest {
    validateRequestProperties(this.properties, request);
    const requestOptions = request.options ?? {};
    // `toolCallingMode` is named in the request inspector (specs/local-model-agent-aids.md, "Tool calling").
    const options = { ...validateOptions(this.optionSpecs, { ...this.options, ...requestOptions }), toolCallingMode: this.toolCalling };
    return {
      messages: request.messages,
      // Off sends no tool definitions; the model can only answer in text.
      tools: this.toolCalling === "off" ? undefined : request.tools,
      // Without tool definitions there is nothing to choose.
      ...(request.toolChoice === undefined || this.toolCalling === "off"
        ? {}
        : { toolChoice: request.toolChoice }),
      responseJsonSchema: request.responseJsonSchema,
      ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
      ...(request.topP === undefined ? {} : { topP: request.topP }),
      ...(request.topK === undefined ? {} : { topK: request.topK }),
      abortSignal: request.abortSignal,
      options,
    };
  }
}

function freezeOptionSpecs(specs: ModelOptionSpecs): ModelOptionSpecs {
  return Object.freeze({
    maxOutputTokens: Object.freeze({ ...specs.maxOutputTokens }),
    reasoningLevel: Object.freeze({
      ...specs.reasoningLevel,
      values: Object.freeze([...specs.reasoningLevel.values]),
    }),
  });
}

function validateOptions(
  specs: ModelOptionSpecs,
  options: ModelOptions,
): Required<ModelOptions> & { requestedReasoningLevel?: string } {
  const maxOutputTokens = options.maxOutputTokens;
  if (
    maxOutputTokens === undefined ||
    !Number.isInteger(maxOutputTokens) ||
    maxOutputTokens <= 0 ||
    maxOutputTokens > specs.maxOutputTokens.max
  ) {
    throw invalidRequest("maxOutputTokens is outside the model option range", {
      maxOutputTokens,
      spec: specs.maxOutputTokens,
    });
  }

  const requested = options.reasoningLevel;
  const reasoningSpec = specs.reasoningLevel;
  const reasoningLevel =
    requested === undefined ? undefined : nearestReasoningLevel(requested, reasoningSpec.values);
  if (requested === undefined || reasoningLevel === undefined) {
    throw invalidRequest("reasoningLevel is not supported by the model", {
      reasoningLevel: requested,
      values: reasoningSpec.values,
    });
  }

  return {
    maxOutputTokens,
    reasoningLevel,
    ...(reasoningLevel === requested ? {} : { requestedReasoningLevel: requested }),
  };
}

function validatePartialOptions(specs: ModelOptionSpecs, options: ModelOptions): ModelOptions {
  const maxOutputTokens = options.maxOutputTokens;
  if (
    maxOutputTokens !== undefined &&
    (!Number.isInteger(maxOutputTokens) ||
      maxOutputTokens <= 0 ||
      maxOutputTokens > specs.maxOutputTokens.max)
  ) {
    throw invalidRequest("maxOutputTokens is outside the model option range", {
      maxOutputTokens,
      spec: specs.maxOutputTokens,
    });
  }
  const reasoningLevel = options.reasoningLevel;
  if (reasoningLevel !== undefined) {
    // A level the model does not accept is replaced by the nearest one it does.
    const nearest = nearestReasoningLevel(reasoningLevel, specs.reasoningLevel.values);
    if (nearest === undefined) {
      throw invalidRequest("reasoningLevel is not supported by the model", {
        reasoningLevel,
        values: specs.reasoningLevel.values,
      });
    }
    return { ...options, reasoningLevel: nearest };
  }
  return { ...options };
}

function validateRequestProperties(properties: ModelProperties, request: ModelRequest): void {
  // Tool definitions follow the resolved tool calling mode (see prepareRequest), not supportsToolCall.
  if (request.responseJsonSchema && !properties.supportsJsonSchemaOutput) {
    throw invalidRequest("Model does not support structured output");
  }

  for (const message of request.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === "image" && !properties.inputFormat.supportsImage) {
        throw invalidRequest("Model does not support image input");
      }
      if (
        block.type === "file" &&
        block.mediaType.toLowerCase() === "application/pdf" &&
        !properties.inputFormat.supportsPdf
      ) {
        throw invalidRequest("Model does not support PDF input");
      }
      if (
        block.type === "file" &&
        block.mediaType.toLowerCase().startsWith("video/") &&
        !properties.inputFormat.supportsVideo
      ) {
        throw invalidRequest("Model does not support video input");
      }
      if (
        block.type === "file" &&
        block.mediaType.toLowerCase().startsWith("audio/") &&
        !properties.inputFormat.supportsAudio
      ) {
        throw invalidRequest("Model does not support audio input");
      }
    }
  }
}

function invalidRequest(message: string, context?: Record<string, unknown>): ModelProtocolError {
  // capability / option Examinations occur executor Before, it will not pass runner The failure is unified;
  // If only retained code/message, TurnError And the Cold Recovery could not know that this was the local test failing before the request was issued.
  return new ModelProtocolError(ModelErrorCode.InvalidModelRequest, message, {
    ...context,
    reason: ModelFailureReason.InvalidRequest,
    retryable: false,
    source: "runtime",
  });
}
