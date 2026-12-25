import { TurnMachineImpl } from "../deps.js";
import {
  buildCancelledSnapshotHistoryEntries,
  hasProviderToolRoundContent,
} from "../provider-tool-rounds/contract.js";
import {
  projectExecutionErrorPayload,
  isModelContextExceededError,
  isTurnCancellationError,
} from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { switchToModelFallback } from "./model-fallback.js";
import { persistCancelledStreamSnapshot } from "./cancelled-stream-persistence.js";
import { type RegularTurnLoopState, recordModelHistoryRound } from "./turn-loop-state.js";
import { recordMainTurnModelUsage } from "./turn-model-step-usage.js";
import { offloadImagesAfterRejection } from "./image-offload.js";
import { discardStepForStreamRule } from "./stream-rules.js";
import { discardStepForLoopMonitor } from "./loop-monitor.js";
import {
  commitTurnRequestEntries,
  completeOutputTokenRecovery,
  hasAssistantReasoningContent,
} from "./turn-output-token-continuation.js";
import type {
  ModelStepResult,
  ModelStepOptions,
  ModelStepContext,
  ModelStepFailureSnapshot,
} from "./model-step-contracts.js";
import { recoverModelStepAfterContextExceeded } from "./model-step-context-recovery.js";

export async function handleModelStepFailure(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: ModelStepOptions,
  context: ModelStepContext,
  streamObservation: ModelStepFailureSnapshot,
  error: unknown,
): Promise<ModelStepResult> {
  const {
    model,
    modelStepIndex,
    modelStartedAt,
    assistantCreatedAt,
    assistantMessageId,
    modelTraceContext,
    streamingToolCoordinator,
    networkEventStartIndex,
    streamRuleWatch,
    loopMonitorWatch,
  } = context;
    const streamRuleMatch = state.turnAbortSignal.aborted ? undefined : streamRuleWatch?.fired();
    if (streamRuleMatch) {
      await recordMainTurnModelUsage(this, state, {
        assistantMessageId,
        error,
        model,
        modelTraceContext,
        networkEventStartIndex,
        startedAt: modelStartedAt,
        status: "cancelled",
      });
      await streamingToolCoordinator.abandon("cancelled");
      await discardStepForStreamRule(this, state, {
        assistantCreatedAt,
        assistantMessageId,
        match: streamRuleMatch,
        model,
        traceContext: modelTraceContext,
      });
      return "continue";
    }
    const loopStop = state.turnAbortSignal.aborted ? undefined : loopMonitorWatch?.stopped();
    if (loopStop) {
      await recordMainTurnModelUsage(this, state, {
        assistantMessageId,
        error,
        model,
        modelTraceContext,
        networkEventStartIndex,
        startedAt: modelStartedAt,
        status: "cancelled",
      });
      await streamingToolCoordinator.abandon("cancelled");
      await discardStepForLoopMonitor(this, state, {
        assistantCreatedAt,
        assistantMessageId,
        detection: loopStop,
        model,
        traceContext: modelTraceContext,
      });
      return "continue";
    }
    await loopMonitorWatch?.reportFlag(modelTraceContext);
    const finalError = error;
    await recordMainTurnModelUsage(this, state, {
      assistantMessageId,
      error: finalError,
      model,
      modelTraceContext,
      networkEventStartIndex,
      startedAt: modelStartedAt,
      status: state.turnAbortSignal.aborted ? "cancelled" : "error",
    });
    const failedRequestId = streamObservation.latestFailedModelRequestId ?? streamObservation.latestModelRequestId;
    const toolCallCountBeforeStreamRecovery = state.toolCallCount;
    if (
      await streamingToolCoordinator.recoverFromModelFailure(
        error,
        assistantCreatedAt,
        failedRequestId ? { failedRequestId } : undefined,
      )
    ) {
      if (state.toolCallCount > toolCallCountBeforeStreamRecovery) {
        completeOutputTokenRecovery(state);
      }
      return "continue";
    }
    await streamingToolCoordinator.abandon(
      state.turnAbortSignal.aborted ? "cancelled" : "model_failed",
    );
    if (
      !state.turnAbortSignal.aborted &&
      streamObservation.latestStreamSnapshot.text.length === 0 &&
      !streamObservation.latestStreamSnapshot.reasoning.some(hasAssistantReasoningContent) &&
      !hasProviderToolRoundContent(streamObservation.latestStreamSnapshot.providerToolRounds) &&
      state.toolCallCount === toolCallCountBeforeStreamRecovery &&
      (await offloadImagesAfterRejection(this, {
        error: finalError,
        messages: options.messages,
        model,
        events: state.events,
        traceContext: modelTraceContext,
      }))
    ) {
      // The request produced nothing; its empty assistant message is closed without an error and
      // the step runs again without images (specs/provider-neutral-models.md "Images a model rejects").
      await this.persistAssistantMessage(
        assistantMessageId,
        state.currentUserMessageId,
        assistantCreatedAt,
        { completed: Date.now() },
        modelTraceContext,
        model,
      );
      state.turnMachine = new TurnMachineImpl(
        TurnMachineImpl.create(
          this.sessionId,
          this.turnNumber,
          state.input,
          state.traceId,
          state.turnId,
        ).start(),
      );
      return "continue";
    }
    if (
      !state.turnAbortSignal.aborted &&
      streamObservation.latestStreamSnapshot.text.length === 0 &&
      !streamObservation.latestStreamSnapshot.reasoning.some(hasAssistantReasoningContent) &&
      !hasProviderToolRoundContent(streamObservation.latestStreamSnapshot.providerToolRounds) &&
      state.toolCallCount === toolCallCountBeforeStreamRecovery &&
      (await switchToModelFallback(this, state, {
        error: finalError,
        traceContext: modelTraceContext,
      }))
    ) {
      // The failed request produced nothing; its empty assistant message is closed without an
      // error and the step runs again on the fallback model.
      await this.persistAssistantMessage(
        assistantMessageId,
        state.currentUserMessageId,
        assistantCreatedAt,
        { completed: Date.now() },
        modelTraceContext,
        model,
      );
      // The request never produced a response; the step starts again like after a reactive compaction.
      state.turnMachine = new TurnMachineImpl(
        TurnMachineImpl.create(
          this.sessionId,
          this.turnNumber,
          state.input,
          state.traceId,
          state.turnId,
        ).start(),
      );
      return "continue";
    }
    if (
      state.turnAbortSignal.aborted &&
      isTurnCancellationError(finalError, state.turnAbortSignal)
    ) {
      await persistCancelledStreamSnapshot(this, {
        assistantCreatedAt,
        assistantMessageId,
        snapshot: streamObservation.latestStreamSnapshot,
        traceContext: modelTraceContext,
      });
      const cancelledEntries = buildCancelledSnapshotHistoryEntries(
        streamObservation.latestStreamSnapshot,
        state.model
          ? { providerId: state.model.providerId, modelId: state.model.modelId }
          : undefined,
      );
      if (cancelledEntries.length > 0) {
        // When cancelled, the durable snapshot is already persisted, so commit the same entries
        // (including any server-executed provider tool rounds) to live history for cold-resume parity.
        commitTurnRequestEntries(this, state.turnRequestState, cancelledEntries);
        recordModelHistoryRound(state);
      }
    }
    const finalErrorRecord =
      finalError && typeof finalError === "object"
        ? (finalError as Record<string, unknown>)
        : undefined;
    const persistedErrorCode =
      typeof finalErrorRecord?.code === "string" ? finalErrorRecord.code : undefined;
    const persistedErrorProjection = projectExecutionErrorPayload(finalError);
    const persistedTurnResult = isTurnCancellationError(finalError, state.turnAbortSignal)
      ? "cancelled"
      : undefined;
    await this.persistAssistantMessage(
      assistantMessageId,
      state.userMessageId,
      assistantCreatedAt,
      {
        completed: Date.now(),
        error: {
          name: finalError instanceof Error ? finalError.name : "UnknownError",
          data: {
            message: finalError instanceof Error ? finalError.message : String(finalError),
            ...(persistedErrorCode ? { code: persistedErrorCode } : {}),
            // The live TurnError carries a structured reason, but the transcript history is not persisted, so cold recovery loses the runtime.
            ...(persistedErrorProjection.attribution
              ? { attribution: persistedErrorProjection.attribution }
              : {}),
            // a user Stop persists only the generic error name/message of the stopped model,
            // Cold hydration cannot distinguish a normal stop from a real provider failure, and ultimately produces a TurnError incorrectly.
            ...(persistedTurnResult ? { turnResult: persistedTurnResult } : {}),
          },
        },
      },
      modelTraceContext,
      model,
    );
    if (
      isModelContextExceededError(finalError) &&
      (await recoverModelStepAfterContextExceeded.call(
        this,
        state,
        finalError,
        modelStepIndex,
        options.requestEntries,
      ))
    ) {
      return "continue";
    }
    throw finalError;
}
