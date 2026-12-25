import {
  CoreErrorType,
  SessionEventType,
  createCoreError,
  createPartId,
  traceContextToLogContext,
  TurnMachineImpl,
} from "../deps.js";
import {
  projectExecutionErrorPayload,
  readRawFinishReason,
  throwIfTurnAborted,
} from "../helpers/index.js";
import type { RuntimeModelTextResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { buildTurnFileChangeSummary } from "../helpers/turn-file-changes.js";
import { executeToolCallsForModelStep } from "./turn-tools.js";
import {
  finishModelStepWithoutToolCalls,
  persistCompletedAssistantStep,
  persistOutputTokenLimitErrorCarrier,
} from "./turn-stop.js";
import { type RegularTurnLoopState, recordModelHistoryRound } from "./turn-loop-state.js";
import { recordMainTurnCacheHitUsage, recordMainTurnModelUsage } from "./turn-model-step-usage.js";
import { measureModelRequestPerformance, serverTimingsPerformance } from "./model-request-performance.js";
import { notePrefillSpeed } from "./prompt-cache-facts.js";
import { autoCompactThresholdTokensFor } from "./compact-threshold.js";
import { drainPrivacyRedactions } from "../helpers/privacy-redactions.js";
import { modelRequestCost } from "../helpers/model-request-cost.js";
import { enforceRunBudgetsAfterModelStep } from "./run-budget.js";
import { hasModelPrice } from "@orvlet/shared/model-cost";
import {
  appendOutputTokenContinuation,
  completeOutputTokenRecovery,
  hasAssistantReasoningContent,
  isReasoningOnlyTruncation,
  OUTPUT_TOKEN_LIMIT_ERROR_MESSAGE,
} from "./turn-output-token-continuation.js";
import { commitAssistantWithProviderToolRounds } from "../provider-tool-rounds/contract.js";
import type {
  ModelStepResult,
  ModelStepOptions,
  ModelStepContext,
  ModelStepDiagnostic,
} from "./model-step-contracts.js";

export async function completeModelStepResult(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: ModelStepOptions,
  context: ModelStepContext,
  result: RuntimeModelTextResult,
  diagnostic: ModelStepDiagnostic,
): Promise<ModelStepResult> {
  const { toolCalls, outputTokenContinuation } = diagnostic;
  const {
    model,
    modelStartedAt,
    assistantCreatedAt,
    assistantMessageId,
    assistantPersistenceAnchor,
    querySource,
    executionContextWindow,
    modelTraceContext,
    streamingToolCoordinator,
    networkEventStartIndex,
  } = context;
  for (const reasoning of result.reasoning ?? []) {
    if (!hasAssistantReasoningContent(reasoning)) continue;
    await this.persistPart(
      {
        id: createPartId(),
        sessionID: this.sessionId,
        messageID: assistantMessageId,
        type: "reasoning",
        text: reasoning.text,
        ...(reasoning.blockIndex !== undefined ? { blockIndex: reasoning.blockIndex } : {}),
        metadata: reasoning.providerOptions,
        time: {
          start: modelStartedAt,
          end: Date.now(),
        },
      },
      modelTraceContext,
    );
  }
  const nonEmptyTextBlocks = (result.textBlocks ?? []).filter((block) => block.text.length > 0);
  if (nonEmptyTextBlocks.length > 0) {
    const textEnd = Date.now();
    for (const block of nonEmptyTextBlocks) {
      await this.persistPart(
        {
          id: createPartId(),
          sessionID: this.sessionId,
          messageID: assistantMessageId,
          type: "text",
          text: block.text,
          ...(block.blockIndex !== undefined ? { blockIndex: block.blockIndex } : {}),
          time: {
            start: modelStartedAt,
            end: textEnd,
          },
        },
        modelTraceContext,
      );
    }
  } else if (state.modelResponse.length > 0) {
    await this.persistPart(
      {
        id: createPartId(),
        sessionID: this.sessionId,
        messageID: assistantMessageId,
        type: "text",
        text: state.modelResponse,
        time: {
          start: modelStartedAt,
          end: Date.now(),
        },
      },
      modelTraceContext,
    );
  }

  const cacheHit =
    querySource === "main_turn" ? recordMainTurnCacheHitUsage(this, result.usage) : undefined;
  // subagent The Documents checkpoint Already persistence, but old gate Only allowed main_turn the
  // Summary of Writing ModelComplete, causes child Details cannot be resumed from the authority incident and cancelled entrance.
  const supportsTurnFileChanges = querySource === "main_turn" || querySource === "subagent";
  const fileChanges =
    supportsTurnFileChanges && toolCalls.length === 0
      ? buildTurnFileChangeSummary(this.currentTurnFileChanges)
      : undefined;
  const measured = measureModelRequestPerformance({
    completedAt: Date.now(),
    events: state.events,
    startIndex: networkEventStartIndex,
    startedAt: modelStartedAt,
  });
  // Server timings (llama.cpp `timings`) join the local measurement (specs/provider-neutral-models.md).
  const serverTimings = serverTimingsPerformance(result.providerMetadata);
  // The task's prefill speed for the resume estimate of a local engine (specs/prompt-cache-idle.md).
  if (cacheHit) notePrefillSpeed(this, serverTimings);
  const performance =
    measured || Object.keys(serverTimings).length > 0 ? { ...measured, ...serverTimings } : undefined;
  const requestCost = modelRequestCost(model, result.usage);
  // Placeholders of this session's filtered requests since its last response (specs/privacy-filter.md).
  const privacyRedactions = drainPrivacyRedactions(this);
  const ownsContextMeter = querySource === "main_turn" || querySource === "subagent";
  const autoCompactThresholdTokens = ownsContextMeter ? autoCompactThresholdTokensFor(this, model) : undefined;
  const modelCompleteEvent = this.createEvent(
    SessionEventType.ModelComplete,
    {
      content: state.modelResponse,
      // The table continuous Real-time events only carry the present model_complete payload.
      // If the main round is usage not to contextWindow, previous task stream cannot be produced usage_update,
      // The long-term task will not be entered context meter of size and hidden.
      // A subagent's own session (query source "subagent") gets its context meter too, with the
      // threshold of its agent (specs/agent-profiles.md "Automatic compaction").
      ...(ownsContextMeter && executionContextWindow !== undefined
        ? { contextWindow: executionContextWindow }
        : {}),
      ...(ownsContextMeter && autoCompactThresholdTokens !== undefined ? { autoCompactThresholdTokens } : {}),
      querySource,
      stopReason: result.finishReason,
      usage: result.usage,
      // Serving model and priced cost (specs/model-cost-and-budgets.md).
      cost: requestCost,
      ...(cacheHit ? { cacheHit } : {}),
      ...(fileChanges ? { fileChanges } : {}),
      ...(performance ? { performance } : {}),
      ...(privacyRedactions ? { privacyRedactions } : {}),
      ...(querySource === "main_turn" && result.contextUsageBreakdown
        ? { contextUsageBreakdown: result.contextUsageBreakdown }
        : {}),
      ...(querySource === "main_turn" && result.contextUsageDetail
        ? { contextUsageDetail: result.contextUsageDetail }
        : {}),
      toolCallCount: toolCalls.length,
    },
    modelTraceContext,
  );
  await this.appendEvent(modelCompleteEvent, modelTraceContext);
  state.events.push(modelCompleteEvent);
  this.lastAssistantCompletedAtMs = Date.now();
  await recordMainTurnModelUsage(this, state, {
    assistantMessageId,
    model,
    modelTraceContext,
    networkEventStartIndex,
    result,
    startedAt: modelStartedAt,
    status: "completed",
    toolCallCount: toolCalls.length,
  });
  // Goal and automation budgets (specs/model-cost-and-budgets.md): after the request's usage is
  // recorded and before its tool calls run. Throws the budget fault that ends the turn.
  if (querySource === "main_turn") {
    try {
      await enforceRunBudgetsAfterModelStep(this, state, requestCost.costUsd, {
        costUnknown: requestCost.costUsd === undefined && hasModelPrice(model.properties.price),
      });
    } catch (error) {
      // A budget stop ends the turn like a cancellation: tools the stream already started are
      // stopped and settled through the normal cleanup before the fault propagates.
      await streamingToolCoordinator.abandon("cancelled");
      throw error;
    }
  }
  state.turnMachine = new TurnMachineImpl(
    state.turnMachine.receiveModelResponse(state.modelResponse),
  );
  throwIfTurnAborted(state.turnAbortSignal);

  this.logger?.info("Model request completed", {
    ...traceContextToLogContext(modelTraceContext),
    durationMs: Date.now() - modelStartedAt,
    event: "model.request.completed",
    module: "core.runtime",
    status: "completed",
    totalTokens: state.tokenCount,
    toolCallCount: toolCalls.length,
  });

  const executableToolCalls = toolCalls.filter((toolCall) => !toolCall.providerExecuted);
  const streamedToolResults = await streamingToolCoordinator.drain(executableToolCalls);
  if (outputTokenContinuation !== "none") {
    // The first fate output-limit The time, the present request It may have a single sex project-memory attachment;
    // query-local The status must be advanced from the actual request number group and cannot be returned to the previous request number group.
    state.turnRequestState.entries = options.requestEntries;
    const assistantCommitted = await persistCompletedAssistantStep(this, state, {
      assistantPersistenceAnchor,
      assistantCreatedAt,
      assistantMessageId,
      includeEmptyAssistant: false,
      modelTraceContext,
      result,
    });
    if (assistantCommitted) recordModelHistoryRound(state);
    if (outputTokenContinuation === "continue") {
      const rawFinishReason = readRawFinishReason(result.providerMetadata);
      const reasoningOnlyTruncation = isReasoningOnlyTruncation({
        finishReason: result.finishReason,
        rawFinishReason,
        text: state.modelResponse,
        toolCallCount: toolCalls.length,
        reasoning: result.reasoning,
        reasoningTokens: result.usage?.reasoningTokens,
      });
      await appendOutputTokenContinuation(this, state, {
        reasoningOnlyTruncation,
        ...(rawFinishReason ? { rawFinishReason } : {}),
      });
      state.reactiveCompactAttemptedInCurrentModelStep = false;
      state.turnMachine = new TurnMachineImpl(state.turnMachine.aggregateResults());
      return "output_continuation";
    }

    const exhaustedError = createCoreError(
      CoreErrorType.ModelError,
      OUTPUT_TOKEN_LIMIT_ERROR_MESSAGE,
      {
        context: {
          providerCode: "model_output_limit_exceeded",
          reason: "model_output_limit_exceeded",
          source: "provider",
        },
        recoverable: true,
      },
    );
    const exhaustedErrorProjection = projectExecutionErrorPayload(
      exhaustedError,
      OUTPUT_TOKEN_LIMIT_ERROR_MESSAGE,
    );
    completeOutputTokenRecovery(state);
    await persistOutputTokenLimitErrorCarrier(this, state, {
      error: {
        name: exhaustedErrorProjection.code ?? exhaustedError.type,
        data: {
          ...(exhaustedErrorProjection.code ? { code: exhaustedErrorProjection.code } : {}),
          message: exhaustedErrorProjection.message,
          // There is cold hydration using retryable Recovery UI recoverable; Recovering the field,
          // Not to extend for a single error transcript/hydration schema.
          retryable: exhaustedError.recoverable,
          ...(exhaustedErrorProjection.attribution
            ? { attribution: exhaustedErrorProjection.attribution }
            : {}),
        },
      },
      finishReason: result.finishReason,
      model,
      modelTraceContext,
    });
    if (state.activeTurn) state.activeTurn.steerable = false;
    // Upward query loop sets max_output_tokens API-error assistant to the outside; here to re-use
    // There is ModelError -> TurnError Express the same real-time error and only end the current Turn command.
    throw exhaustedError;
  }
  completeOutputTokenRecovery(state);
  if (executableToolCalls.length === 0) {
    return await finishModelStepWithoutToolCalls.call(this, state, {
      assistantPersistenceAnchor,
      assistantCreatedAt,
      assistantMessageId,
      modelTraceContext,
      result,
    });
  }

  state.toolCallCount += executableToolCalls.length;
  // Combination Repair: Tool Calling assistant must enter simultaneously canonical history with this round request history.
  // Only write canonical history It will make the outcome of the tool lose its correspondence assistant tool-call.
  if (commitAssistantWithProviderToolRounds(this, state, result, executableToolCalls)) {
    recordModelHistoryRound(state);
    // Once this assistant is accepted, a later tool cancellation still replays its request.
    // Save the instruction before tool execution can suspend or fail, without completing the step.
    if (result.appendedMessages?.length || result.signedReasoningReset) {
      await this.persistAssistantMessage(
        assistantMessageId,
        state.currentUserMessageId,
        assistantCreatedAt,
        {
          ...(result.appendedMessages?.length ? { appendedMessages: result.appendedMessages } : {}),
          ...(result.signedReasoningReset ? { signedReasoningReset: true } : {}),
        },
        modelTraceContext,
        model,
      );
    }
  }
  const toolStepResult = await executeToolCallsForModelStep.call(this, state, {
    assistantCreatedAt,
    assistantMessageId,
    modelTraceContext,
    result,
    toolCalls: executableToolCalls,
    streamedToolResults,
  });
  return toolStepResult;
}
