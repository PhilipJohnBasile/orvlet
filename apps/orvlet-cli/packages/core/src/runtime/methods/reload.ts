// `/reload`: re-read the task's instructions, skills, memory index and extension context without
// a model request (specs/reload-command.md). It runs as a turn of its own, like `/rewind` status.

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
import { reloadContextSources, type ContextReloadOutcome } from "./reload-context.js";
import { recordTurnUsageFact } from "./usage-observability.js";

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** The local reply of `/reload`. */
export function formatReloadResponse(outcome: ContextReloadOutcome): string {
  const changes: string[] = [];
  if (outcome.skillsAdded.length > 0) changes.push(`${outcome.skillsAdded.length} added: ${outcome.skillsAdded.join(", ")}`);
  if (outcome.skillsRemoved.length > 0) {
    changes.push(`${outcome.skillsRemoved.length} removed: ${outcome.skillsRemoved.join(", ")}`);
  }
  const parts = [
    `instructions (${plural(outcome.instructionFiles, "file")}${outcome.instructionsChanged ? ", changed" : ""})`,
    `${plural(outcome.skillCount, "skill")}${changes.length > 0 ? ` (${changes.join("; ")})` : ""}`,
  ];
  if (outcome.memoryEnabled) parts.push(`the memory index${outcome.memoryIndexChanged ? " (changed)" : ""}`);
  const anyChange =
    outcome.instructionsChanged ||
    changes.length > 0 ||
    outcome.memoryIndexChanged ||
    outcome.extensionContextChanged;
  const lines = [
    `Reloaded ${parts.length === 3 ? `${parts[0]}, ${parts[1]} and ${parts[2]}` : parts.join(" and ")}.`,
    anyChange
      ? "The next message uses them; the model's prompt cache for the earlier instructions is not reused."
      : "Nothing changed since they were last read.",
  ];
  for (const failure of outcome.failures) lines.push(`${failure} The previous version is kept.`);
  return lines.join(" ");
}

export async function executeReloadCommand(
  this: AgentRuntimeInternal,
  input: string,
  turnId: TurnId,
  turnTraceContext: TraceContext,
  abortSignal?: AbortSignal,
  inputId?: string,
): Promise<TurnResult> {
  const events: SessionEvent[] = [];
  const startedAt = Date.now();
  // The protocol's active turn kinds are regular, compact and rewind; like `/rewind` status this is
  // a local, non-steerable command turn, so it reports the same kind to clients.
  const activeTurn = this.beginActiveTurn(turnId, turnTraceContext, "rewind", false);

  return runWithContextAsync(turnTraceContext, async () => {
    await this.ensureSessionPersisted(input, turnTraceContext);
    const turnStartedEvent = this.createEvent(
      SessionEventType.TurnStarted,
      { turnNumber: this.turnNumber, input, inputId },
      turnTraceContext,
    );
    await this.appendEvent(turnStartedEvent, turnTraceContext);
    events.push(turnStartedEvent);

    try {
      throwIfTurnAborted(abortSignal);
      const response =
        this.config.subagentContext || this.config.workflowActor
          ? "/reload is not available in a subagent or workflow actor task."
          : formatReloadResponse(await reloadContextSources(this, turnTraceContext));
      throwIfTurnAborted(abortSignal);
      this.logger?.info("Reload command completed", {
        ...traceContextToLogContext(turnTraceContext),
        durationMs: Date.now() - startedAt,
        event: "reload.completed",
        module: "core.runtime",
        status: "completed",
      });

      // The reply is shown as a notice row in the conversation (TurnComplete's response is not).
      const reloadedEvent = this.createEvent(
        SessionEventType.ContextReloaded,
        { summary: response },
        turnTraceContext,
      );
      await this.appendEvent(reloadedEvent, turnTraceContext);
      events.push(reloadedEvent);

      const turnUsage = createModelUsageSummaryFromEvents(events);
      const completeEvent = this.createEvent(
        SessionEventType.TurnComplete,
        {
          response,
          tokenCount: 0,
          usage: turnUsage,
          toolCallCount: 0,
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
      return {
        response,
        turnId,
        traceId: turnTraceContext.traceId,
        usage: turnUsage,
        events,
        projection,
      };
    } catch (error) {
      const coreError = createTurnFailureError(error, abortSignal, "Reload failed");
      await appendTurnOutcomeEvent(this, {
        coreError,
        events,
        durationMs: Date.now() - startedAt,
        turnPhase: "reload",
        inputId,
        traceContext: turnTraceContext,
        fallbackMessage: "Reload failed",
        logEvent: "reload.failed",
        logLabel: "Reload",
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
