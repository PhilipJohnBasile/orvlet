import { getModelUsageTotalTokens, traceContextToLogContext } from "../deps.js";
import {
  createModelContextExceededFinishError,
  objectKeys,
  finalizeSuspiciousEmptyModelResult,
  isContextExceededFinishReason,
  createToolCallInReasoningError,
  isSuspiciousEmptyModelResult,
  isToolCallInReasoning,
  readRawFinishReason,
} from "../helpers/index.js";
import type { RuntimeModelTextResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import { recordMainTurnModelUsage } from "./turn-model-step-usage.js";
import { discardStepForStreamRule } from "./stream-rules.js";
import { discardStepForLoopMonitor } from "./loop-monitor.js";
import { discardRefusedStepForRetry, emitModelRefused } from "./refusal-retry.js";
import { discardStepForConfidence, judgeStepConfidence } from "../confidence-routing.js";
import { resolveRefusalRetryModel } from "../task-routing.js";
import { isRefusalFinish } from "@orvlet/shared/task-routing";
import {
  classifyOutputTokenContinuation,
  resolveOutputTokenContinuationReasoningLevel,
} from "./turn-output-token-continuation.js";
import type {
  ModelStepResult,
  ModelStepOptions,
  ModelStepContext,
  ModelStepDiagnostic,
} from "./model-step-contracts.js";
import { recoverModelStepAfterContextExceeded } from "./model-step-context-recovery.js";

export async function applyModelStepResultPolicy(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  context: ModelStepContext,
  result: RuntimeModelTextResult,
): Promise<ModelStepResult | undefined> {
  const {
    model,
    modelStartedAt,
    assistantCreatedAt,
    assistantMessageId,
    querySource,
    modelTraceContext,
    streamingToolCoordinator,
    networkEventStartIndex,
    streamRuleWatch,
    loopMonitorWatch,
  } = context;
  const lateStreamRuleMatch = streamRuleWatch?.fired();
  if (lateStreamRuleMatch) {
    // The response finished before the abort took effect; it is discarded all the same.
    await recordMainTurnModelUsage(this, state, {
      assistantMessageId,
      model,
      modelTraceContext,
      networkEventStartIndex,
      result,
      startedAt: modelStartedAt,
      status: "completed",
      toolCallCount: 0,
    });
    await streamingToolCoordinator.abandon("cancelled");
    await discardStepForStreamRule(this, state, {
      assistantCreatedAt,
      assistantMessageId,
      match: lateStreamRuleMatch,
      model,
      traceContext: modelTraceContext,
    });
    return "continue";
  }

  const lateLoopStop = loopMonitorWatch?.stopped();
  if (lateLoopStop) {
    // The response finished before the abort took effect; it is discarded all the same.
    await recordMainTurnModelUsage(this, state, {
      assistantMessageId,
      model,
      modelTraceContext,
      networkEventStartIndex,
      result,
      startedAt: modelStartedAt,
      status: "completed",
      toolCallCount: 0,
    });
    await streamingToolCoordinator.abandon("cancelled");
    await discardStepForLoopMonitor(this, state, {
      assistantCreatedAt,
      assistantMessageId,
      detection: lateLoopStop,
      model,
      traceContext: modelTraceContext,
    });
    return "continue";
  }
  await loopMonitorWatch?.reportFlag(modelTraceContext);

  // A refusal of the task's main agent (specs/model-routing-and-review-loops.md, "Refusal retry").
  const refused =
    querySource === "main_turn" &&
    isRefusalFinish(result.finishReason, readRawFinishReason(result.providerMetadata)) &&
    this.extractToolCallsFromResult(result).length === 0;
  if (refused) {
    const retryModel = await resolveRefusalRetryModel(this, state);
    if (retryModel) {
      await recordMainTurnModelUsage(this, state, {
        assistantMessageId,
        model,
        modelTraceContext,
        networkEventStartIndex,
        result,
        startedAt: modelStartedAt,
        status: "completed",
        toolCallCount: 0,
      });
      await streamingToolCoordinator.abandon("cancelled");
      await discardRefusedStepForRetry(this, state, {
        assistantCreatedAt,
        assistantMessageId,
        model,
        retryModel,
        traceContext: modelTraceContext,
      });
      return "continue";
    }
    await emitModelRefused(this, state, model, modelTraceContext);
  }

  // Confidence parts of the task's routing (specs/confidence-step-pruning.md, specs/confidence-aware-handoff.md).
  const confidence = await judgeStepConfidence(this, state, {
    providerMetadata: result.providerMetadata,
    model,
    querySource,
    hasToolCalls: this.extractToolCallsFromResult(result).length > 0,
  });
  if (confidence.action !== "keep") {
    await recordMainTurnModelUsage(this, state, {
      assistantMessageId,
      model,
      modelTraceContext,
      networkEventStartIndex,
      result,
      startedAt: modelStartedAt,
      status: "completed",
      toolCallCount: 0,
    });
    await streamingToolCoordinator.abandon("cancelled");
    await discardStepForConfidence(this, state, {
      assistantCreatedAt,
      assistantMessageId,
      model,
      outcome: confidence,
      traceContext: modelTraceContext,
    });
    return "continue";
  }

  return undefined;
}
export async function diagnoseModelStepResult(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: ModelStepOptions,
  context: ModelStepContext,
  result: RuntimeModelTextResult,
): Promise<ModelStepDiagnostic | "continue"> {
  const {
    modelStepIndex,
    executionModelSelection,
    modelTraceContext,
  } = context;
  state.modelResponse = result.text;
  state.modelStepCount += 1;
  state.tokenCount += getModelUsageTotalTokens(result.usage);

  if (result.usage.cacheReadTokens && result.usage.cacheReadTokens > 0) {
    this.messageHistory.setCacheHit(result.usage.cacheReadTokens);
  }

  const extractedToolCalls = this.extractToolCallsFromResult(result);
  const roundToolCallIds = new Set(
    (result.providerToolRounds ?? []).map((round) => round.toolCall.id),
  );
  let toolCalls = extractedToolCalls.filter((toolCall) => !roundToolCallIds.has(toolCall.id));
  const providerExecutedToolCallCount = extractedToolCalls.length - toolCalls.length;
  const providerToolCallCount = toolCalls.length;
  const localTerminalResponse =
    state.automationCreateLimitReached === true ||
    state.toolStepLimitReached === true ||
    state.repeatedToolFailureLimitReached === true;
  if (state.automationCreateLimitReached && toolCalls.length > 0) {
    // Even though the provider has tools=[], if the model subsequently hallucinates tool calls, they must not re-enter the executor;
    // A user turn past the deadline is a pure-text end boundary.
    this.logger?.warn("Ignored tool calls after automation create limit was reached", {
      event: "automation.create_limit.tool_calls_ignored",
      module: "core.runtime",
      status: "completed",
      toolCallCount: toolCalls.length,
    });
    toolCalls = [];
    state.modelResponse = buildAutomationCreateLimitFallback(state.input);
  } else if (state.automationCreateLimitReached && state.modelResponse.trim().length === 0) {
    state.modelResponse = buildAutomationCreateLimitFallback(state.input);
  } else if (state.toolStepLimitReached || state.repeatedToolFailureLimitReached) {
    if (toolCalls.length > 0) {
      // The step was offered no tools; calls named anyway never reach the executor.
      this.logger?.warn("Ignored tool calls after tool-step or repeated-failure limit", {
        event: state.repeatedToolFailureLimitReached
          ? "model.repeated_failed_tool_breaker.tool_calls_ignored"
          : "profile.tool_step_limit.tool_calls_ignored",
        module: "core.runtime",
        status: "completed",
        toolCallCount: toolCalls.length,
      });
      toolCalls = [];
    }
    if (state.modelResponse.trim().length === 0) {
      state.modelResponse = state.repeatedToolFailureLimitReached
        ? "Stopped retrying after the same tool call failed repeatedly. Please check the file path or error details above and let me know how you'd like to proceed."
        : TOOL_STEP_LIMIT_FALLBACK;
    }
  }
  const usage = result.usage ?? {};
  const responseLength = state.modelResponse.length;
  const rawFinishReason = readRawFinishReason(result.providerMetadata);
  // The Automation create-limit has taken over terminating the current response; if it is empty
  // provider tool calls are reinterpreted later as a length or context reason.
  const outputTokenContinuation = localTerminalResponse
    ? "none"
    : classifyOutputTokenContinuation({
        continuationCount: state.turnRequestState.outputTokenContinuationCount,
        reasoningLevel: resolveOutputTokenContinuationReasoningLevel(state),
        finishReason: result.finishReason,
        rawFinishReason,
        toolCallCount: providerToolCallCount,
      });
  this.logger?.info("Model response diagnostics", {
    ...traceContextToLogContext(modelTraceContext),
    event: "model.response.diagnostics",
    finishReason: result.finishReason,
    module: "core.runtime",
    providerMetadataKeys: objectKeys(result.providerMetadata),
    rawFinishReason,
    responseEmpty: responseLength === 0,
    responseLength,
    status: "completed",
    toolCallCount: toolCalls.length,
    usageCacheReadTokens: usage.cacheReadTokens,
    usageCacheWriteTokens: usage.cacheWriteTokens,
    usageInputTokens: usage.inputTokens,
    usageOutputTokens: usage.outputTokens,
    usageReasoningTokens: usage.reasoningTokens,
    usageTotalTokens: usage.totalTokens,
  });
  if (
    !localTerminalResponse &&
    outputTokenContinuation === "none" &&
    toolCalls.length === 0 &&
    isContextExceededFinishReason(result.finishReason, rawFinishReason)
  ) {
    // Super window provider It may be returning the empty and zero usage; It must be identified first overflow,
    // Otherwise it will be suspicious empty Packed in normal ModelError, followed reactive compact cannot be triggered.
    const contextError = createModelContextExceededFinishError({
      finishReason: result.finishReason,
      rawFinishReason,
    });
    if (
      await recoverModelStepAfterContextExceeded.call(
        this,
        state,
        contextError,
        modelStepIndex,
        options.requestEntries,
      )
    ) {
      return "continue";
    }
    throw contextError;
  }
  if (
    isToolCallInReasoning(
      rawFinishReason,
      responseLength,
      toolCalls.length + providerExecutedToolCallCount,
    )
  ) {
    throw createToolCallInReasoningError(result.finishReason, executionModelSelection);
  }
  if (
    !localTerminalResponse &&
    outputTokenContinuation === "none" &&
    isSuspiciousEmptyModelResult(
      result.finishReason,
      responseLength,
      toolCalls.length + providerExecutedToolCallCount,
      usage,
    )
  ) {
    this.logger?.warn("Model returned an empty non-stop result", {
      ...traceContextToLogContext(modelTraceContext),
      event: "model.response.suspicious_empty",
      finishReason: result.finishReason,
      module: "core.runtime",
      rawFinishReason,
      responseLength,
      status: "completed",
      toolCallCount: toolCalls.length,
      usageTotalTokens: usage.totalTokens,
    });
    finalizeSuspiciousEmptyModelResult({
      finishReason: result.finishReason,
      model: executionModelSelection,
      providerMetadata: result.providerMetadata,
      rawFinishReason,
    });
  }
  // AI SDK It may be non-standard output-limit to be unified other; Runtime After the recovery,
  // live Event and persistence must be used in conjunction length, At the same time from above diagnostics retain provider The original facts.
  if (outputTokenContinuation !== "none") result.finishReason = "length";
  return { toolCalls, outputTokenContinuation };
}
const TOOL_STEP_LIMIT_FALLBACK =
  "This run reached its tool-step limit before writing a report. Nothing more was done.";

function buildAutomationCreateLimitFallback(input: string): string {
  if (/\p{Script=Han}/u.test(input)) {
    return "The timely task is achieved 20 The upper limit, this time not created. please go to ”Automatization” manually remove one of the already existing tasks after re-examination.";
  }
  return "The limit of 20 scheduled tasks has been reached, so no task was created. Manually delete an existing task on the Automations page, then try again.";
}
