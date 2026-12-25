import {
  CompactPhase,
  CompactReason,
  CompactTrigger,
  DEFAULT_COMPACT_CONTEXT_WINDOW,
  traceContextToLogContext,
  estimateMessageTokens,
  hasEnoughMessagesToCompact,
  type SessionEvent,
  type TraceContext,
} from "../deps.js";
import {
  throwIfTurnAborted,
  isTurnCancellationError,
  buildRuntimeProviderRequestMessages,
} from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { CompactAttemptOutcome, ReactiveCompactLoopContext } from "./turn-loop-state.js";
import { buildProviderUsageTokenOverride } from "./compact-token-override.js";
import { autoCompactThresholdTokensFor } from "./compact-threshold.js";

export async function reactiveCompactAfterContextExceeded(
  this: AgentRuntimeInternal,
  originalError: unknown,
  turnTraceContext: TraceContext,
  events: SessionEvent[],
  abortSignal: AbortSignal | undefined,
  context: ReactiveCompactLoopContext,
): Promise<CompactAttemptOutcome> {
  throwIfTurnAborted(abortSignal);

  if (this.config.compact?.enabled === false) {
    this.logger?.warn("Reactive compact skipped because compact is disabled", {
      ...traceContextToLogContext(turnTraceContext),
      errorMessage: originalError instanceof Error ? originalError.message : String(originalError),
      event: "compact.reactive.skipped",
      modelStepIndex: context.modelStepIndex,
      module: "core.runtime",
      rapidRefillCount: context.rapidRefillCount,
      reason: "disabled",
    });
    return "skipped";
  }

  const activeEntries = context.activeEntries ?? context.turnRequestState.entries;
  const activeProjection = buildRuntimeProviderRequestMessages(this, {
    entries: activeEntries,
    applyCacheControl: false,
    model: context.model,
  });
  const { messages: activeMessages, sourceEntries } = activeProjection;
  if (!hasEnoughMessagesToCompact(activeMessages)) {
    this.logger?.warn("Reactive compact skipped because there is not enough history", {
      ...traceContextToLogContext(turnTraceContext),
      errorMessage: originalError instanceof Error ? originalError.message : String(originalError),
      event: "compact.reactive.skipped",
      messageCount: activeMessages.length,
      modelStepIndex: context?.modelStepIndex,
      module: "core.runtime",
      rapidRefillCount: context?.rapidRefillCount,
      reason: "not_enough_messages",
    });
    return "skipped";
  }

  const tokenOverride = buildProviderUsageTokenOverride(activeMessages, sourceEntries);
  const contextWindow = context.model.properties.contextWindow;
  const autoCompactThreshold = autoCompactThresholdTokensFor(this, context.model);

  this.logger?.warn("Reactive compact started after model context overflow", {
    ...traceContextToLogContext(turnTraceContext),
    errorMessage: originalError instanceof Error ? originalError.message : String(originalError),
    event: "compact.reactive.started",
    messageCount: activeMessages.length,
    modelStepIndex: context?.modelStepIndex,
    module: "core.runtime",
    rapidRefillCount: context?.rapidRefillCount,
    tokenCount: estimateMessageTokens(activeMessages),
  });

  try {
    const compactResult = await this.compactActiveConversation(
      undefined,
      turnTraceContext,
      events,
      {
        abortSignal,
        ...(autoCompactThreshold !== undefined ? { autoCompactThreshold } : {}),
        compactContextTelemetry: {
          inputTokens: tokenOverride?.tokenCount ?? estimateMessageTokens(activeMessages),
          policyContextWindowTokens:
            contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0
              ? Math.floor(contextWindow)
              : DEFAULT_COMPACT_CONTEXT_WINDOW,
          ...(autoCompactThreshold !== undefined ? { thresholdTokens: autoCompactThreshold } : {}),
          tokenSource: tokenOverride?.source ?? "estimate",
        },
        compactReason: CompactReason.ProviderOverflow,
        initialPromptTooLongCause: originalError,
        phase: CompactPhase.Reactive,
        trigger: CompactTrigger.Reactive,
        activeEntries,
        model: context.model,
      },
    );
    if (compactResult.outcome === "skipped") {
      return "skipped";
    }
    context.turnRequestState.entries = compactResult.entries;
    this.autoCompactConsecutiveFailures = 0;
    this.logger?.info("Reactive compact completed; retrying model request", {
      ...traceContextToLogContext(turnTraceContext),
      event: "compact.reactive.completed",
      modelStepIndex: context?.modelStepIndex,
      module: "core.runtime",
      rapidRefillCount: context?.rapidRefillCount,
    });
    return "compacted";
  } catch (error) {
    if (isTurnCancellationError(error, abortSignal)) {
      throw error;
    }
    this.autoCompactConsecutiveFailures++;
    this.logger?.warn("Reactive compact failed after model context overflow", {
      ...traceContextToLogContext(turnTraceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "compact.reactive.failed",
      failureCount: this.autoCompactConsecutiveFailures,
      modelStepIndex: context?.modelStepIndex,
      module: "core.runtime",
      rapidRefillCount: context?.rapidRefillCount,
    });
    return "failed";
  }
}
