import {
  traceContextToLogContext,
  type ModelReasoningContentBlock,
  type ModelTextContentBlock,
  type ModelToolCall,
  type ModelUsage,
} from "../deps.js";
import {
  buildSuspiciousEmptyDiagnostics,
  finalizeSuspiciousEmptyModelResult,
  isContextExceededFinishReason,
  createToolCallInReasoningError,
  isSuspiciousEmptyModelResult,
  isToolCallInReasoning,
  readRawFinishReason,
} from "../helpers/index.js";
import type { RunModelTextRequestOptions, RuntimeModelTextResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { isOutputTokenLimitFinishReason } from "./turn-output-token-continuation.js";
import type { ModelStreamRequest } from "./model-stream-contract.js";
import type { ProviderToolRound } from "../provider-tool-rounds/contract.js";

export function finalizeRuntimeModelStream(
  this: AgentRuntimeInternal,
  options: RunModelTextRequestOptions,
  executionModelSelection: ModelStreamRequest["executionModelSelection"],
  result: {
    contextUsageBreakdown: ModelStreamRequest["contextUsageBreakdown"];
    contextUsageDetail?: ModelStreamRequest["contextUsageDetail"];
    finishReason: string;
    providerMetadata: Record<string, unknown> | undefined;
    providerToolRounds?: ProviderToolRound[];
    reasoning: ModelReasoningContentBlock[];
    appendedMessages: RuntimeModelTextResult["appendedMessages"];
    signedReasoningReset?: boolean;
    text: string;
    textBlocks?: ModelTextContentBlock[];
    toolCalls: ModelToolCall[];
    usage: ModelUsage;
  },
): RuntimeModelTextResult {
  const {
    contextUsageBreakdown,
    contextUsageDetail,
    finishReason,
    providerMetadata,
    providerToolRounds,
    reasoning,
    appendedMessages,
    signedReasoningReset,
    text,
    textBlocks,
    toolCalls,
    usage,
  } = result;
  const roundToolCallIds = new Set((providerToolRounds ?? []).map((round) => round.toolCall.id));
  const nonRoundToolCallCount = toolCalls.filter(
    (toolCall) => !roundToolCallIds.has(toolCall.id),
  ).length;
  const rawFinishReason = readRawFinishReason(providerMetadata);
  const outputTokenLimit = isOutputTokenLimitFinishReason(finishReason, rawFinishReason);
  const contextExceeded =
    nonRoundToolCallCount === 0 &&
    !outputTokenLimit &&
    isContextExceededFinishReason(finishReason, rawFinishReason);
  if (contextExceeded) {
    // If you have here HTTP 200 + finish metadata Pre-wrapped into an abnormal flow, will be first re-covered by the general break flow,
    // And then surrounded turn The layer Reactive Compact. The original result, by turn The layer unified processing overwindow.
    this.logger?.warn("Model stream ended with provider context overflow", {
      ...traceContextToLogContext(options.traceContext),
      event: "model.runtime.stream.context_exceeded",
      finishReason,
      module: "core.runtime",
      modelProviderId: executionModelSelection.providerId,
      modelId: executionModelSelection.modelId,
      rawFinishReason,
      textLength: text.length,
      toolCallCount: nonRoundToolCallCount,
    });
  }

  // It only sends out start/prelude after that finishReason=unknown At the end, they will be remembered turn-model-step
  // of suspicious empty. Here is returning result before to wash again providerMetadata/empty completion.
  if (isToolCallInReasoning(rawFinishReason, text.length, toolCalls.length)) {
    throw createToolCallInReasoningError(finishReason, executionModelSelection);
  }
  if (
    !contextExceeded &&
    !outputTokenLimit &&
    isSuspiciousEmptyModelResult(finishReason, text.length, toolCalls.length, usage)
  ) {
    // Some providers answer a failed request with HTTP 200 and an empty SSE stream. Log the finish
    // reason and providerMetadata before failing so the cause is not reduced to a generic message.
    this.logger?.warn("Model stream ended with suspicious empty completion", {
      ...traceContextToLogContext(options.traceContext),
      event: "model.runtime.stream.suspicious_empty",
      module: "core.runtime",
      modelProviderId: executionModelSelection.providerId,
      modelId: executionModelSelection.modelId,
      textLength: text.length,
      toolCallCount: toolCalls.length,
      ...buildSuspiciousEmptyDiagnostics({
        finishReason,
        providerMetadata,
        rawFinishReason,
      }),
    });
    finalizeSuspiciousEmptyModelResult({
      finishReason,
      model: executionModelSelection,
      providerMetadata,
      rawFinishReason,
    });
  }

  return {
    ...(contextUsageBreakdown.length > 0 ? { contextUsageBreakdown } : {}),
    ...(contextUsageDetail ? { contextUsageDetail } : {}),
    finishReason,
    providerMetadata,
    ...(providerToolRounds && providerToolRounds.length > 0 ? { providerToolRounds } : {}),
    reasoning: reasoning.length > 0 ? reasoning : undefined,
    ...(appendedMessages?.length ? { appendedMessages } : {}),
    ...(signedReasoningReset ? { signedReasoningReset: true } : {}),
    text,
    ...(textBlocks ? { textBlocks } : {}),
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    usage,
  };
}
