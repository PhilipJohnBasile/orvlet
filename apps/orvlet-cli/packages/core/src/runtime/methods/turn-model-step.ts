import { forkSeedInputTokens } from "./fork-seed.js";
import {
  SessionEventType,
  createChildTraceContext,
  createMessageId,
  createPartId,
  type MessageId,
  type ModelNetworkStatusEvent,
  type ModelToolContract,
} from "../deps.js";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import { throwIfTurnAborted, isTurnCancellationError } from "../helpers/index.js";
import type {
  DrainedPendingInputDiagnostics,
  RunModelTextRequestOptions,
  RuntimeModelTextResult,
} from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { hasModelFallback, maybeStartOnCanary, skipTrippedModel } from "./model-fallback.js";
import { withModelInvocationContext } from "./runtime-model.js";
import { captureAssistantPersistenceAnchor } from "./turn-stop.js";
import { createStreamingToolCoordinator } from "./streaming-tool-coordinator.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import { querySourceForTask } from "./turn-model-step-usage.js";
import {
  buildProviderUsageTokenOverride,
  estimateCurrentModelInputTokens,
} from "./compact-token-override.js";
import { estimateToolSchemaTokens } from "../../tool/deferred-tools.js";
import { createStepStreamRuleWatch } from "./stream-rules.js";
import { createStepLoopMonitorWatch } from "./loop-monitor.js";
import { resolveModelStepMaxOutputTokens, resolveNormalRequestMaxOutputTokens } from "./model-token-limits.js";
import type {
  ModelStepResult,
  ModelStepContext,
  ModelStepFailureSnapshot,
} from "./model-step-contracts.js";
import { handleModelStepFailure } from "./model-step-failure.js";
import { applyModelStepResultPolicy, diagnoseModelStepResult } from "./model-step-result-policy.js";
import { completeModelStepResult } from "./model-step-result-commit.js";

export function estimateStepInputTokensForOutputBudget(input: {
  contextWindow: number | undefined;
  forkSeedTokens: number;
  messages: RunModelTextRequestOptions["messages"];
  sourceEntries: readonly (RuntimeMessageEntry | undefined)[];
  toolCalling?: string;
  tools?: readonly ModelToolContract[];
}): number {
  const usageOverride = buildProviderUsageTokenOverride(input.messages, input.sourceEntries);
  const baseTokens =
    (usageOverride?.tokenCount ?? estimateCurrentModelInputTokens(input.messages, input.sourceEntries)) +
    input.forkSeedTokens;
  if (
    input.contextWindow === undefined ||
    !Number.isFinite(input.contextWindow) ||
    input.contextWindow > 16_384 ||
    usageOverride !== undefined ||
    input.toolCalling === "off" ||
    !input.tools?.length
  ) {
    return baseTokens;
  }
  const wireToolTokens = input.tools.reduce(
    (sum, tool) => sum + estimateToolSchemaTokens(tool),
    0,
  );
  return baseTokens + wireToolTokens;
}

export async function runModelBackedTurnStep(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: {
    drainedSteerForNextRequest?: DrainedPendingInputDiagnostics;
    latestRealUserMessageIndex?: number;
    messages: RunModelTextRequestOptions["messages"];
    sourceEntries: readonly (RuntimeMessageEntry | undefined)[];
    recordedMessages: RunModelTextRequestOptions["messages"];
    requestEntries: readonly RuntimeMessageEntry[];
    tools: ModelToolContract[];
  },
): Promise<ModelStepResult> {
  const assistantMessageId = createMessageId();
  const stepTelemetry = this.agentTelemetry.step({
    stepId: assistantMessageId,
    stepIndex: state.modelStepCount,
  });
  return stepTelemetry.run(async () => {
    try {
      const result = await runModelBackedTurnStepImpl.call(
        this,
        state,
        options,
        assistantMessageId,
      );
      stepTelemetry.finishCompleted(
        result === "output_continuation"
          ? "model_completed"
          : result === "continue"
            ? "tool_requested"
            : "turn_completed",
      );
      return result;
    } catch (error) {
      if (isTurnCancellationError(error, state.turnAbortSignal)) {
        stepTelemetry.finishCancelled("abort_signal");
      } else {
        stepTelemetry.finishFailed("unhandled", "unknown", error);
      }
      throw error;
    }
  });
}

async function runModelBackedTurnStepImpl(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: {
    drainedSteerForNextRequest?: DrainedPendingInputDiagnostics;
    latestRealUserMessageIndex?: number;
    messages: RunModelTextRequestOptions["messages"];
    sourceEntries: readonly (RuntimeMessageEntry | undefined)[];
    recordedMessages: RunModelTextRequestOptions["messages"];
    requestEntries: readonly RuntimeMessageEntry[];
    tools: ModelToolContract[];
  },
  assistantMessageId: MessageId,
): Promise<ModelStepResult> {
  if (state.modelStepCount === 0) await maybeStartOnCanary(this, state, String(state.turnId), state.turnTraceContext);
  await skipTrippedModel(this, state, state.turnTraceContext);
  const model = state.model;
  const modelStepIndex = state.modelStepCount;
  const modelStartedAt = Date.now();
  const assistantCreatedAt = modelStartedAt;
  const assistantPersistenceAnchor = captureAssistantPersistenceAnchor(this);
  const querySource = querySourceForTask(this.config.taskType);
  const executionModelSelection = { providerId: model.providerId, modelId: model.modelId };
  // The budget request is a clear decision of the Agent implementation chain. An ordinary Turn chooses the fill upper limit for the model statement,
  // ModelFactory no longer hides the request parameters that carry long-term ModelSelection/Active Model state.
  const executionMaxOutputTokens = model.optionSpecs.maxOutputTokens.max;
  const executionContextWindow = model.properties.contextWindow;
  const modelTraceContext = createChildTraceContext(state.turnTraceContext, {
    attributes: {
      providerId: String(model.providerId),
      modelId: String(model.modelId),
      iteration: state.toolCallCount === 0 ? 0 : Math.ceil(state.toolCallCount / 10),
      querySource,
    },
  });

  this.logModelRequestSteeringContext({
    activeTurn: state.activeTurn,
    drained: options.drainedSteerForNextRequest,
    messages: options.messages,
    modelStepCount: state.modelStepCount,
    traceContext: modelTraceContext,
  });
  await this.persistAssistantMessage(
    assistantMessageId,
    state.currentUserMessageId,
    assistantCreatedAt,
    undefined,
    modelTraceContext,
    model,
  );
  await this.persistPart(
    {
      id: createPartId(),
      sessionID: this.sessionId,
      messageID: assistantMessageId,
      type: "step-start",
    },
    modelTraceContext,
  );

  const modelRequestEvent = this.createEvent(
    SessionEventType.ModelRequest,
    {
      // The auto-renewal hint belongs only to this request and should not be written to the persisted ModelRequest track.
      messages: options.recordedMessages,
      providerId: String(model.providerId),
      modelId: String(model.modelId),
      querySource,
      toolCount: options.tools.length,
      iteration: state.toolCallCount === 0 ? 0 : Math.ceil(state.toolCallCount / 10),
    },
    modelTraceContext,
  );
  await this.appendEvent(modelRequestEvent, modelTraceContext);
  state.events.push(modelRequestEvent);
  const streamingToolCoordinator = createStreamingToolCoordinator(this, state, {
    assistantMessageId,
    model,
    traceContext: modelTraceContext,
  });
  const networkEventStartIndex = state.events.length;
  // Stream rules watch the main agent's visible text (specs/stream-rules.md).
  const streamRuleWatch = createStepStreamRuleWatch(this, state, querySource);
  // The loop monitor watches the same text and the streamed token log-probabilities (specs/loop-monitor.md).
  const loopMonitorWatch = createStepLoopMonitorWatch(this, state, querySource, model);
  const stepAbortSignal = loopMonitorWatch?.signal
    ? AbortSignal.any([streamRuleWatch?.signal ?? state.turnAbortSignal, loopMonitorWatch.signal])
    : (streamRuleWatch?.signal ?? state.turnAbortSignal);
  const streamObservation: ModelStepFailureSnapshot = {
    latestStreamSnapshot: { reasoning: [], text: "" },
    latestModelRequestId: undefined,
    latestFailedModelRequestId: undefined,
  };
  let lastLoopMetricsAt = 0;
  const streamRecoveryRequest = state.pendingStreamRecoveryRequest;
  state.pendingStreamRecoveryRequest = undefined;
  const recordModelNetworkStatus = (event: ModelNetworkStatusEvent): void => {
    if (event.type === "model_request_started") {
      streamObservation.latestModelRequestId = event.requestId;
      return;
    }
    if (event.type === "model_stream_stalled" || event.type === "model_request_failed") {
      streamObservation.latestFailedModelRequestId = event.requestId;
    }
  };

  const context: ModelStepContext = {
    model,
    modelStepIndex,
    modelStartedAt,
    assistantCreatedAt,
    assistantMessageId,
    assistantPersistenceAnchor,
    querySource,
    executionModelSelection,
    executionContextWindow,
    modelTraceContext,
    streamingToolCoordinator,
    networkEventStartIndex,
    streamRuleWatch,
    loopMonitorWatch,
  };
  let result: RuntimeModelTextResult;
  try {
    // A request observer can trip the child budget. Use the normal cancellation path to close the step.
    throwIfTurnAborted(state.turnAbortSignal);
    const baselineMaxOutputTokens = resolveNormalRequestMaxOutputTokens({
      modelMaxOutputTokens: executionMaxOutputTokens,
    });
    // With a fallback left, a rate-limit, overload or server failure switches models instead of
    // being retried on this one (specs/provider-neutral-models.md "Model fallback").
    // Text tool calling accepts a call of any tool the offered-tools gate allows, including a
    // deferred tool called by its exact name (specs/local-model-agent-aids.md).
    const fallbackAvailable = hasModelFallback(this, state);
    const callableToolNames =
      model.toolCalling === "text" && state.offeredToolNames ? [...state.offeredToolNames] : undefined;
    const requestModel =
      fallbackAvailable || callableToolNames || loopMonitorWatch
        ? withModelInvocationContext(model, () => ({
            ...(fallbackAvailable ? { modelFallbackAvailable: true } : {}),
            ...(callableToolNames ? { callableToolNames } : {}),
            ...(loopMonitorWatch
              ? { onTokenLogprobs: (chunk: { logprobs: readonly number[]; entropy?: readonly (number | undefined)[]; text: string }) => loopMonitorWatch.onTokenLogprobs(chunk) }
              : {}),
          }))
        : model;
    const heuristicInputTokens = estimateStepInputTokensForOutputBudget({
      contextWindow: executionContextWindow,
      forkSeedTokens: forkSeedInputTokens(this, options.messages, options.sourceEntries),
      messages: options.messages,
      sourceEntries: options.sourceEntries,
      toolCalling: model.toolCalling,
      tools: options.tools,
    });
    const hasProviderUsageAnchor =
      buildProviderUsageTokenOverride(options.messages, options.sourceEntries) !== undefined;
    let effectiveInputTokens = heuristicInputTokens;
    if (
      model.countInputTokens &&
      executionContextWindow !== undefined &&
      executionContextWindow > 0 &&
      executionContextWindow <= 32_768 &&
      !hasProviderUsageAnchor &&
      heuristicInputTokens >= Math.floor(executionContextWindow * 0.72)
    ) {
      const nativeCount = await model.countInputTokens({
        messages: options.messages,
        tools: model.toolCalling === "off" ? [] : options.tools,
        abortSignal: stepAbortSignal,
      });
      if (nativeCount && Number.isFinite(nativeCount.tokenCount)) {
        effectiveInputTokens = nativeCount.tokenCount;
      }
    }
    result = await this.runModelTextRequest({
      abortSignal: stepAbortSignal,
      assistantMessageId,
      events: state.events,
      maxOutputTokens: resolveModelStepMaxOutputTokens({
        baselineMaxOutputTokens,
        contextWindow: executionContextWindow,
        estimatedCurrentUsage: effectiveInputTokens,
        modelContextBudgetStrategy: this.config.modelContextBudgetStrategy,
      }),
      latestRealUserMessageIndex: options.latestRealUserMessageIndex,
      messages: options.messages,
      sourceEntries: options.sourceEntries,
      documentSourceEntries: options.requestEntries,
      model: requestModel,
      onStreamSnapshot: (snapshot) => {
        streamObservation.latestStreamSnapshot = snapshot;
      },
      onModelNetworkStatus: recordModelNetworkStatus,
      onStreamReasoningDelta: (text) => streamingToolCoordinator.recordReasoningDelta(text),
      onStreamTextDelta: (text, forceMetrics = false) => {
        if (text) {
          streamingToolCoordinator.recordTextDelta(text);
          streamRuleWatch?.onTextDelta(text);
          loopMonitorWatch?.onTextDelta(text);
        }
        const metrics = loopMonitorWatch?.metrics();
        const now = Date.now();
        if (!metrics || (!forceMetrics && now - lastLoopMetricsAt < 250)) return undefined;
        lastLoopMetricsAt = now;
        return metrics;
      },
      onStreamToolCall: (toolCall) => streamingToolCoordinator.accept(toolCall),
      streamRecovery: streamRecoveryRequest,
      tools: options.tools,
      ...(state.withheldTools?.length ? { withheldTools: state.withheldTools } : {}),
      modelStepIndex: state.modelStepCount,
      traceContext: modelTraceContext,
    });
    throwIfTurnAborted(state.turnAbortSignal);
    streamRuleWatch?.checkFinalText(result.text);
  } catch (error) {
    return await handleModelStepFailure.call(this, state, options, context, streamObservation, error);
  }
  const discarded = await applyModelStepResultPolicy.call(this, state, context, result);
  if (discarded !== undefined) return discarded;
  const diagnostic = await diagnoseModelStepResult.call(this, state, options, context, result);
  if (diagnostic === "continue") return diagnostic;
  return await completeModelStepResult.call(this, state, options, context, result, diagnostic);
}
