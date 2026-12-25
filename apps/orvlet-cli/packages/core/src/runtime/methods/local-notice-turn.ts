// A local command turn with a one-line reply shown as a notice row (the `/reload` shape): no model
// request, ordered by the runtime command queue, never in the middle of a model step. Used by
// `/reset-cache` and by the refusal of a private `!!` command in an external-agent task.

import {
  CoreErrorType,
  SessionEventType,
  createModelUsageSummaryFromEvents,
  runWithContextAsync,
  traceContextToLogContext,
} from "../deps.js";
import type { SessionEvent, TraceContext, TurnId } from "../deps.js";
import {
  appendTurnOutcomeEvent,
  createTurnFailureError,
  throwIfTurnAborted,
} from "../helpers/index.js";
import type { TurnResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { recordTurnUsageFact } from "./usage-observability.js";

export async function runLocalNoticeTurn(
  runtime: AgentRuntimeInternal,
  params: {
    input: string;
    turnId: TurnId;
    traceContext: TraceContext;
    abortSignal?: AbortSignal;
    inputId?: string;
    /** Log event and label, for example `prompt_cache.reset` / "Reset cache". */
    logEvent: string;
    label: string;
    produce(): Promise<string>;
  },
): Promise<TurnResult> {
  const { input, turnId, traceContext, abortSignal, inputId } = params;
  const events: SessionEvent[] = [];
  const startedAt = Date.now();
  // A local, non-steerable command turn, reported to clients like `/reload` and `/rewind` status.
  const activeTurn = runtime.beginActiveTurn(turnId, traceContext, "rewind", false);

  return runWithContextAsync(traceContext, async () => {
    await runtime.ensureSessionPersisted(input, traceContext);
    const turnStartedEvent = runtime.createEvent(
      SessionEventType.TurnStarted,
      { turnNumber: runtime.turnNumber, input, inputId },
      traceContext,
    );
    await runtime.appendEvent(turnStartedEvent, traceContext);
    events.push(turnStartedEvent);

    try {
      throwIfTurnAborted(abortSignal);
      const response = await params.produce();
      throwIfTurnAborted(abortSignal);
      runtime.logger?.info(`${params.label} completed`, {
        ...traceContextToLogContext(traceContext),
        event: params.logEvent,
        module: "core.runtime",
        status: "completed",
      });
      // Shown as the same local notice row as `/reload`'s reply.
      const noticeEvent = runtime.createEvent(SessionEventType.ContextReloaded, { summary: response }, traceContext);
      await runtime.appendEvent(noticeEvent, traceContext);
      events.push(noticeEvent);

      const turnUsage = createModelUsageSummaryFromEvents(events);
      const completeEvent = runtime.createEvent(
        SessionEventType.TurnComplete,
        {
          response,
          tokenCount: 0,
          usage: turnUsage,
          toolCallCount: 0,
          duration: Date.now() - startedAt,
          resultType: "success",
          cacheStats: runtime.messageHistory.getCacheStats(),
          inputId,
        },
        traceContext,
      );
      await runtime.appendEvent(completeEvent, traceContext);
      events.push(completeEvent);
      await recordTurnUsageFact(runtime, {
        completedAt: Date.now(),
        events,
        startedAt,
        status: "completed",
        traceContext,
        turnId,
      });
      runtime.turnNumber++;
      const projection = await runtime.rebuildProjection();
      return { response, turnId, traceId: traceContext.traceId, usage: turnUsage, events, projection };
    } catch (error) {
      const coreError = createTurnFailureError(error, abortSignal, `${params.label} failed`);
      await appendTurnOutcomeEvent(runtime, {
        coreError,
        events,
        durationMs: Date.now() - startedAt,
        turnPhase: "reload",
        inputId,
        traceContext,
        fallbackMessage: `${params.label} failed`,
        logEvent: `${params.logEvent}_failed`,
        logLabel: params.label,
      });
      await recordTurnUsageFact(runtime, {
        completedAt: Date.now(),
        error: coreError,
        events,
        startedAt,
        status: coreError.type === CoreErrorType.TurnCancelled ? "cancelled" : "error",
        traceContext,
        turnId,
      });
      throw coreError;
    }
  }).finally(() => {
    runtime.finishActiveTurn(activeTurn);
  });
}
