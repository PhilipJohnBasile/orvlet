import { ModelRequestSessionType, type ModelToolChoice } from "@orvlet/contracts";
import { chatProfileFor, samplingFor, stopSequencesFor } from "@orvlet/shared";
import { Output, jsonSchema } from "ai";
import type { EnvRecord } from "./model-execution.js";
import { toAiSdkMessages } from "./transform.js";
import { toAiSdkTools } from "./tool-transform.js";
import type { ModelToolWirePlan } from "@orvlet/provider";
import { nativeWireName } from "./native-tool-wire.js";
import type {
  AiSdkGenerateTextOptions,
  AiSdkModelTextRequest,
  AiSdkStreamTextOptions,
  ResolvedAiSdkModel,
} from "./runner-runtime.js";
import { createModelRequestAttributionHeaders, type ModelStatusContext } from "./runner-status.js";
import { withTaskPreset } from "./task-preset-request.js";

type ExperimentalIncludeWithResponseBody = {
  requestBody?: boolean;
  responseBody?: boolean;
};

function mergeRequestHeaders(
  providerHeaders: Record<string, string> | undefined,
  attributionHeaders: Record<string, string>,
): Record<string, string> {
  return {
    ...providerHeaders,
    ...attributionHeaders,
  };
}

function modelRequestHeaders(input: {
  resolved: ResolvedAiSdkModel;
  statusContext: ModelStatusContext;
  env?: EnvRecord;
}): Record<string, string> {
  const headers = mergeRequestHeaders(
    input.resolved.headers,
    createModelRequestAttributionHeaders(input.statusContext, input.env),
  );
  if (!input.resolved.reportsPromptProgress) return headers;

  // Only the Host-bound Engine placeholder sets this capability; a loopback URL is not enough to identify it.
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() === "x-orvlet-priority") delete headers[name];
  }
  headers["X-Orvlet-Priority"] =
    input.statusContext.modelRequestSessionType === ModelRequestSessionType.Other
      ? "background"
      : "interactive";
  return headers;
}

export function createGenerateTextOptions(presetInput: {
  env?: EnvRecord;
  includeModelIO: boolean;
  request: AiSdkModelTextRequest;
  resolved: ResolvedAiSdkModel;
  statusContext: ModelStatusContext;
}): AiSdkGenerateTextOptions {
  // Row 2927: the saved task preset of an Orvlet Engine model fills knobs the request leaves unset.
  const input = { ...presetInput, request: withTaskPreset(presetInput.request, presetInput.resolved).request };
  const providerOptions = mergeProviderOptions(
    input.resolved.providerOptions,
    input.request.providerOptions,
  );
  const requestProviderOptions = withNativeGenerateOutputFormat({
    providerOptions,
    responseJsonSchema: input.request.responseJsonSchema,
    resolved: input.resolved,
  });
  return removeUndefined({
    model: input.resolved.model,
    messages: toAiSdkMessages(input.request.messages, {
      apiFormat: resolveProviderApiFormat(providerOptions),
      providerOptions,
      providerKind: input.resolved.providerKind,
      modelId: String(input.resolved.modelId),
      inputFormat: input.resolved.properties?.inputFormat,
      ...toolWireOptions(input),
    }),
    tools: toAiSdkTools(input.request.tools, {
      providerKind: input.resolved.providerKind,
      modelId: input.resolved.modelId,
      requiresMfjsToolSchema: input.resolved.properties.requiresMfjsToolSchema,
      supportsNativeWebSearch: input.resolved.properties.supportsNativeWebSearch,
      ...toolWireOptions(input),
    }),
    toolChoice: toAiSdkToolChoice(input.request.toolChoice, input.resolved),
    ...samplingFor(chatProfileFor(String(input.resolved.modelId)), input.request),
    topK: input.request.topK,
    presencePenalty: input.request.presencePenalty,
    frequencyPenalty: input.request.frequencyPenalty,
    stopSequences: stopSequencesFor(
      chatProfileFor(String(input.resolved.modelId)),
      input.request.stopSequences,
    ),
    seed: input.request.seed,
    output: input.request.responseJsonSchema
      ? Output.object({ schema: jsonSchema(input.request.responseJsonSchema) })
      : undefined,
    providerOptions: requestProviderOptions,
    abortSignal: input.request.abortSignal,
    headers: modelRequestHeaders(input),
    // Orvlet owns system-message construction in core/context. Keep AI SDK from
    // printing its generic system-message warning to process stderr.
    allowSystemInMessages: true,
    maxRetries: 0,
    experimental_include: input.includeModelIO
      ? {
          requestBody: true,
          responseBody: true,
        }
      : undefined,
  }) as AiSdkGenerateTextOptions;
}

export function createStreamTextOptions(presetInput: {
  env?: EnvRecord;
  includeModelIO: boolean;
  request: AiSdkModelTextRequest;
  resolved: ResolvedAiSdkModel;
  statusContext: ModelStatusContext;
}): AiSdkStreamTextOptions {
  // Row 2927: the saved task preset of an Orvlet Engine model fills knobs the request leaves unset.
  const input = { ...presetInput, request: withTaskPreset(presetInput.request, presetInput.resolved).request };
  const providerOptions = mergeProviderOptions(
    input.resolved.providerOptions,
    input.request.providerOptions,
  );
  return removeUndefined({
    model: input.resolved.model,
    messages: toAiSdkMessages(input.request.messages, {
      apiFormat: resolveProviderApiFormat(providerOptions),
      providerOptions,
      providerKind: input.resolved.providerKind,
      modelId: String(input.resolved.modelId),
      inputFormat: input.resolved.properties?.inputFormat,
      ...toolWireOptions(input),
    }),
    tools: toAiSdkTools(input.request.tools, {
      providerKind: input.resolved.providerKind,
      modelId: input.resolved.modelId,
      requiresMfjsToolSchema: input.resolved.properties.requiresMfjsToolSchema,
      supportsNativeWebSearch: input.resolved.properties.supportsNativeWebSearch,
      ...toolWireOptions(input),
    }),
    toolChoice: toAiSdkToolChoice(input.request.toolChoice, input.resolved),
    ...samplingFor(chatProfileFor(String(input.resolved.modelId)), input.request),
    topK: input.request.topK,
    presencePenalty: input.request.presencePenalty,
    frequencyPenalty: input.request.frequencyPenalty,
    stopSequences: stopSequencesFor(
      chatProfileFor(String(input.resolved.modelId)),
      input.request.stopSequences,
    ),
    seed: input.request.seed,
    providerOptions,
    abortSignal: input.request.abortSignal,
    headers: modelRequestHeaders(input),
    // Orvlet owns system-message construction in core/context. Keep AI SDK from
    // printing its generic system-message warning to process stderr.
    allowSystemInMessages: true,
    maxRetries: 0,
    // AI SDK will swallow Anthropic message_start and other metadata events; compact needs
    // in-adapter observation of raw events to accurately handle SSE retry; raw chunks are not sent to Core/UI.
    // The Orvlet Engine's prompt_progress chunks are read raw, for the waiting row's progress bar.
    // Chunk log-probabilities are read raw for the loop monitor (specs/loop-monitor.md).
    includeRawChunks:
      input.request.preserveProviderStreamBoundaries ||
      input.resolved.reportsPromptProgress ||
      (input.resolved.streamsTokenLogprobs && input.request.onTokenLogprobs)
        ? true
        : undefined,
    // The streamed response body is only captured when model I/O debugging is on.
    experimental_include: createStreamExperimentalInclude(input),
  }) as AiSdkStreamTextOptions;
}

function createStreamExperimentalInclude(input: {
  includeModelIO: boolean;
}): ExperimentalIncludeWithResponseBody | undefined {
  if (input.includeModelIO) {
    return {
      requestBody: true,
      responseBody: true,
    };
  }
  return undefined;
}

/** The native tool wire of a Responses provider's model (specs/model-capability-lifecycle.md). */
function toolWireOptions(input: { resolved: ResolvedAiSdkModel }): { toolWire?: ModelToolWirePlan } {
  return input.resolved.providerKind === "openai" && input.resolved.toolWire ? { toolWire: input.resolved.toolWire } : {};
}

function toAiSdkToolChoice(
  toolChoice: ModelToolChoice | undefined,
  resolved: ResolvedAiSdkModel,
): AiSdkGenerateTextOptions["toolChoice"] | undefined {
  // A forced tool that travels natively is named by its wire key in the tool set.
  if (toolChoice && typeof toolChoice === "object" && toolChoice.type === "tool" && resolved.providerKind === "openai") {
    const wireName = nativeWireName(toolChoice.toolName, resolved.toolWire);
    if (wireName) return { type: "tool", toolName: wireName };
  }
  return toolChoice as AiSdkGenerateTextOptions["toolChoice"] | undefined;
}

function mergeProviderOptions(
  base?: Record<string, unknown>,
  override?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!base && !override) {
    return undefined;
  }
  // The provider's own `openai` options (`store: false`, specs/openai-responses-stateless-reasoning.md)
  // survive a request that sets other `openai` options.
  const baseOpenAi = asPlainRecord(base?.openai);
  const overrideOpenAi = asPlainRecord(override?.openai);
  return {
    ...base,
    ...override,
    ...(baseOpenAi && overrideOpenAi ? { openai: { ...baseOpenAi, ...overrideOpenAi } } : {}),
  };
}

function withNativeGenerateOutputFormat(input: {
  providerOptions: Record<string, unknown> | undefined;
  resolved: ResolvedAiSdkModel;
  responseJsonSchema: AiSdkModelTextRequest["responseJsonSchema"];
}): Record<string, unknown> | undefined {
  if (!input.responseJsonSchema || input.resolved.providerKind !== "anthropic") {
    return input.providerOptions;
  }

  const anthropicOptions = asPlainRecord(input.providerOptions?.anthropic);
  return {
    ...input.providerOptions,
    // Lite role: the real model ID may not be in the AI SDK capability table;
    // explicit schema: we must keep targeting output_config, not fall back to the JSON tool.
    anthropic: { ...anthropicOptions, structuredOutputMode: "outputFormat" },
  };
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function resolveProviderApiFormat(providerOptions?: Record<string, unknown>): string | undefined {
  const apiFormat = providerOptions?.apiFormat;
  return typeof apiFormat === "string" ? apiFormat : undefined;
}

function removeUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, entryValue]) => entryValue !== undefined),
  ) as Partial<T>;
}
