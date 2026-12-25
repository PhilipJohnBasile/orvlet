import {
  CompactPhase,
  CompactReason,
  CompactTrigger,
  CoreErrorType,
  SessionEventType,
  createModelUsageSummaryFromEvents,
  runWithContextAsync,
  traceContextToLogContext,
  shouldAutoCompact,
  type AutoCompactPolicyConfig,
  type SessionEvent,
  type TraceContext,
  type TurnId,
  type Model,
  type MessageId,
} from "../deps.js";
import { persistQueueHold } from "./queue-recovery-state.js";
import {
  throwIfTurnAborted,
  createTurnFailureError,
  isTurnCancellationError,
  appendTurnOutcomeEvent,
  buildRuntimeProviderRequestMessages,
  estimateRuntimeEntryTokens,
  shedRuntimeEntriesBeforeAutoCompact,
} from "../helpers/index.js";
import {
  filterTurnLocalRequestEntries,
  preserveCanonicalContextPrefix,
} from "./turn-output-token-continuation.js";
import type { TurnResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { autoCompactDecisionLogContext } from "./compact-log-context.js";
import { autoCompactPolicyConfigFor } from "./compact-threshold.js";
import type { AutoCompactLoopContext, AutoCompactOutcome } from "./turn-loop-state.js";
import { recordTurnUsageFact } from "./usage-observability.js";
import { buildProviderUsageTokenOverride } from "./compact-token-override.js";
import { compactActiveConversationLocally, recordAskCompactionNotice } from "./compact-local.js";
import { executeInPlaceClearContext } from "./clear-context.js";

export async function executeManualCompact(
  this: AgentRuntimeInternal,
  input: string,
  customInstructions: string | undefined,
  turnId: TurnId,
  turnTraceContext: TraceContext,
  abortSignal?: AbortSignal,
  inputId?: string,
  model?: Model,
  /** "Summarize up to here" (specs/partial-compaction.md). */
  preserveFromMessageId?: MessageId,
  /** "clear" performs an in-place fresh context reset (/clear; specs/composer-and-thread-ergonomics.md). */
  compactMode?: "summarize" | "clear",
): Promise<TurnResult> {
  const events: SessionEvent[] = [];
  const startedAt = Date.now();
  const activeTurn = this.beginActiveTurn(turnId, turnTraceContext, "compact", false);
  return runWithContextAsync(turnTraceContext, async () => {
    this.logger?.info("Compact started", {
      ...traceContextToLogContext(turnTraceContext),
      event: "compact.started",
      inputLength: input.length,
      module: "core.runtime",
      status: "started",
    });

    await this.ensureSessionPersisted(input, turnTraceContext);

    const turnStartedEvent = this.createEvent(
      SessionEventType.TurnStarted,
      {
        turnNumber: this.turnNumber,
        input,
        inputId,
        foregroundExecutionId: this.activeForegroundExecution?.foregroundExecutionId,
        // handmade /compact is command maintenance, not a real user query.
        // The event remains raw input, easy to recover/check, but v4 Projects cannot render it as a user bubble.
        inputVisibility: "model-only",
      },
      turnTraceContext,
    );
    await this.appendEvent(turnStartedEvent, turnTraceContext);
    events.push(turnStartedEvent);

    try {
      throwIfTurnAborted(abortSignal);
      const compactResult =
        compactMode === "clear"
          ? await executeInPlaceClearContext(this, turnTraceContext, events, {
              abortSignal,
              compactReason: CompactReason.UserRequested,
              phase: CompactPhase.StandaloneTurn,
              ...(inputId ? { sourceCommandId: inputId } : {}),
              ...(model ? { model } : {}),
            })
          : await this.compactActiveConversation(
              customInstructions,
              turnTraceContext,
              events,
              {
                abortSignal,
                compactReason: CompactReason.UserRequested,
                phase: CompactPhase.StandaloneTurn,
                ...(inputId ? { sourceCommandId: inputId } : {}),
                ...(model ? { model } : {}),
                ...(preserveFromMessageId ? { preserveFromMessageId } : {}),
              },
            );
      throwIfTurnAborted(abortSignal);

      const turnUsage = createModelUsageSummaryFromEvents(events);
      const completeEvent = this.createEvent(
        SessionEventType.TurnComplete,
        {
          response: compactResult.displayText,
          tokenCount: compactResult.tokenCount,
          usage: turnUsage,
          toolCallCount: 0,
          historyRoundCount: 1,
          duration: Date.now() - startedAt,
          resultType: "success",
          cacheStats: this.messageHistory.getCacheStats(),
          inputId,
        },
        turnTraceContext,
      );
      await this.appendEvent(completeEvent, turnTraceContext);
      events.push(completeEvent);
      await recordTurnUsageFact(this, {
        completedAt: Date.now(),
        events,
        startedAt,
        status: "completed",
        traceContext: turnTraceContext,
        turnId,
      });

      this.turnNumber++;
      const projection = await this.rebuildProjection();
      this.logger?.info("Compact completed", {
        ...traceContextToLogContext(turnTraceContext),
        durationMs: Date.now() - startedAt,
        event: "compact.completed",
        module: "core.runtime",
        status: "completed",
      });

      return {
        response: compactResult.displayText,
        turnId,
        traceId: turnTraceContext.traceId,
        usage: turnUsage,
        events,
        projection,
      };
    } catch (error) {
      const coreError = createTurnFailureError(error, abortSignal, "Compact failed");
      const preserveQueueAutoDrainOnCancel =
        coreError.type === CoreErrorType.TurnCancelled &&
        this.activeForegroundExecution?.preserveQueueAutoDrainOnCancel === true;
      if (coreError.type === CoreErrorType.TurnCancelled && !preserveQueueAutoDrainOnCancel) {
        // Stop compact with ordinary Stop; the line is suspended again, and the external line FIFO restore window is closed at the same time.
        this.queueAutoDrain = false;
        this.queueExternalDrainActive = false;
        if (this.activeForegroundExecution?.stopOrigin === "user") {
          await persistQueueHold(this, { held: true, reason: "stopped" });
        }
      }
      await appendTurnOutcomeEvent(this, {
        coreError,
        events,
        durationMs: Date.now() - startedAt,
        turnPhase: "compact",
        inputId,
        traceContext: turnTraceContext,
        fallbackMessage: "Compact failed",
        logEvent: "compact.failed",
        logLabel: "Compact",
        preserveQueueAutoDrainOnCancel,
      });
      await recordTurnUsageFact(this, {
        completedAt: Date.now(),
        error: coreError,
        events,
        startedAt,
        status: coreError.type === CoreErrorType.TurnCancelled ? "cancelled" : "error",
        traceContext: turnTraceContext,
        turnId,
      });

      throw coreError;
    }
  }).finally(() => {
    this.finishActiveTurn(activeTurn);
  });
}

export async function autoCompactIfNeeded(
  this: AgentRuntimeInternal,
  turnTraceContext: TraceContext,
  events: SessionEvent[],
  abortSignal: AbortSignal | undefined,
  context: AutoCompactLoopContext,
): Promise<AutoCompactOutcome> {
  throwIfTurnAborted(abortSignal);

  const config: AutoCompactPolicyConfig = autoCompactPolicyConfigFor(this, context.model);
  const activeEntries = context.turnRequestState.entries;
  const activeProjection = buildRuntimeProviderRequestMessages(this, {
    entries: activeEntries,
    applyCacheControl: false,
    model: context.model,
  });
  const { messages: activeMessages, sourceEntries } = activeProjection;
  const tokenOverride = buildProviderUsageTokenOverride(activeMessages, sourceEntries);
  const decision = shouldAutoCompact({
    messages: activeMessages,
    config,
    consecutiveFailures: this.autoCompactConsecutiveFailures,
    tokenOverride,
    lastCompactPostTokens: this.lastAutoCompactPostTokens,
  });

  if (!decision.shouldCompact) {
    this.logger?.debug("Auto compact skipped", {
      ...traceContextToLogContext(turnTraceContext),
      event: "compact.auto.skipped",
      module: "core.runtime",
      compactReason: context.compactReason,
      modelStepIndex: context.modelStepIndex,
      phase: context.phase,
      reason: decision.reason,
      ...autoCompactDecisionLogContext(decision),
    });
    return "skipped";
  }

  if (context.rapidRefill.shouldBlock) {
    this.logger?.warn("Autocompact rapid-refill breaker tripped", {
      ...traceContextToLogContext(turnTraceContext),
      event: "compact.rapid_refill_breaker",
      compactReason: context.compactReason,
      consecutiveRapidRefills: context.rapidRefill.consecutiveRapidRefills,
      modelStepIndex: context.modelStepIndex,
      module: "core.runtime",
      phase: context.phase,
      status: "failed",
      toolTurnsSinceCompact: context.rapidRefill.toolTurnsSinceCompact,
      trigger: CompactTrigger.Auto,
      ...autoCompactDecisionLogContext(decision),
    });
    return "rapid_refill_blocked";
  }

  // Strategies (specs/model-context-compaction.md): "ask" only shows a notice.
  const strategy = config.strategy ?? "summarize";
  if (strategy === "ask") {
    await recordAskCompactionNotice(this, turnTraceContext, events, { ...context, tokenCount: decision.tokenCount });
    return "skipped";
  }

  // Row 3454 (specs/dec-2026-audit-council-upgrades.md): before triggering heavy lossy compaction
  // (except explicit "clear"), attempt deterministic two-stage progressive context shedding
  // (stale assistant reasoning, then older user media handles) via `shedContextBeforeCompaction`.
  if (strategy !== "clear" && decision.threshold !== undefined) {
    const shed = shedRuntimeEntriesBeforeAutoCompact({
      entries: activeEntries,
      messages: activeMessages,
      sourceEntries,
      currentTokenCount: decision.tokenCount,
      thresholdTokens: decision.threshold,
      latestRealUserMessageIndex: activeProjection.diagnostics.latestRealUserMessageIndex,
    });
    if (shed.applied && shed.payload) {
      const recordableEntries = filterTurnLocalRequestEntries(shed.entries);
      this.messageHistory.replaceMessages(
        preserveCanonicalContextPrefix(
          this.messageHistory.borrowReadOnlyRuntimeEntries(),
          recordableEntries,
        ),
      );
      context.turnRequestState.entries = shed.entries;
      const boundaryPayload = {
        ...shed.payload,
        traceId: turnTraceContext.traceId,
        turnId: turnTraceContext.turnId,
      };
      const boundaryEvent = this.createEvent(
        SessionEventType.MicrocompactBoundary,
        boundaryPayload,
        turnTraceContext,
      );
      await this.appendEvent(boundaryEvent, turnTraceContext);
      events.push(boundaryEvent);
      this.logger?.info("Progressive context shedding avoided heavy auto-compaction", {
        ...traceContextToLogContext(turnTraceContext),
        event: "compact.progressive_shed.applied",
        compactReason: context.compactReason,
        mediaBlobsSpilled: shed.mediaBlobsSpilled,
        modelStepIndex: context.modelStepIndex,
        module: "core.runtime",
        phase: context.phase,
        postMicrocompactTokenCount: boundaryPayload.postMicrocompactTokenCount,
        preMicrocompactTokenCount: boundaryPayload.preMicrocompactTokenCount,
        thinkingBlocksDropped: shed.thinkingBlocksDropped,
        tokensSaved: boundaryPayload.tokensSaved,
      });
      return "skipped";
    }
  }

  this.logger?.info("Auto compact started", {
    ...traceContextToLogContext(turnTraceContext),
    event: "compact.auto.started",
    compactReason: context.compactReason,
    modelStepIndex: context.modelStepIndex,
    module: "core.runtime",
    phase: context.phase,
    ...autoCompactDecisionLogContext(decision),
  });

  try {
    const compactResult =
      strategy === "truncate" || strategy === "clear"
        ? await compactActiveConversationLocally.call(this, turnTraceContext, events, {
            strategy,
            abortSignal,
            autoCompactThreshold: decision.threshold,
            currentTokenCount: decision.tokenCount,
            compactReason: context.compactReason,
            phase: context.phase,
            model: context.model,
            activeEntries,
          })
        : await this.compactActiveConversation(
      undefined,
      turnTraceContext,
      events,
      {
        abortSignal,
        compactContextTelemetry: {
          inputTokens: decision.tokenCount,
          policyContextWindowTokens: decision.contextWindow,
          thresholdTokens: decision.threshold,
          tokenSource: decision.tokenSource,
        },
        autoCompactThreshold: decision.threshold,
        compactReason: context.compactReason,
        phase: context.phase,
        trigger: CompactTrigger.Auto,
        activeEntries,
        ...(context.model ? { model: context.model } : {}),
      },
    );
    if (compactResult.outcome === "skipped") {
      return "skipped";
    }
    context.turnRequestState.entries = compactResult.entries;
    this.autoCompactConsecutiveFailures = 0;
    this.lastAutoCompactPostTokens = estimateRuntimeEntryTokens(compactResult.entries);
    this.logger?.info("Auto compact completed", {
      ...traceContextToLogContext(turnTraceContext),
      event: "compact.auto.completed",
      compactReason: context.compactReason,
      modelStepIndex: context.modelStepIndex,
      module: "core.runtime",
      phase: context.phase,
      ...autoCompactDecisionLogContext(decision),
    });
    return "compacted";
  } catch (error) {
    if (isTurnCancellationError(error, abortSignal)) {
      throw error;
    }
    this.autoCompactConsecutiveFailures++;
    this.logger?.warn("Auto compact failed", {
      ...traceContextToLogContext(turnTraceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "compact.auto.failed",
      failureCount: this.autoCompactConsecutiveFailures,
      compactReason: context.compactReason,
      modelStepIndex: context.modelStepIndex,
      module: "core.runtime",
      phase: context.phase,
      ...autoCompactDecisionLogContext(decision),
    });
    return "failed";
  }
}

export { reactiveCompactAfterContextExceeded } from "./compact-reactive.js";
