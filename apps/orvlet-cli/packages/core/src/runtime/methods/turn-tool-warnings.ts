import { SessionEventType } from "../deps.js";
import type { ModelToolCall, TraceContext } from "../deps.js";
import {
  buildRepeatedFailedToolCallBreakerReminderBody,
  buildRepeatedFailedToolCallWarnReminderBody,
  buildRepeatedToolCallReminderBody,
  buildToolCallBudgetReminderBody,
  detectRepeatedFailedToolCallBreaker,
  detectRepeatedToolCallWarnings,
  detectToolCallBudgetWarning,
} from "../helpers/index.js";
import type { ToolExecutionResult } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import { systemReminderAttachmentEntry } from "../../agent/message-history.js";
import { commitTurnRequestEntries } from "./turn-output-token-continuation.js";

export async function handleToolCallAnomalyWarnings(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: {
    modelTraceContext: TraceContext;
    results?: readonly ToolExecutionResult[];
    toolCalls: ModelToolCall[];
  },
): Promise<void> {
  const budgetWarning = detectToolCallBudgetWarning(
    state.toolCallCount,
    options.toolCalls.length,
    state,
    runtime.config.modelAnomalyGuard,
  );
  if (budgetWarning) {
    if (budgetWarning.warningInjected) {
      commitTurnRequestEntries(runtime, state.turnRequestState, [
        systemReminderAttachmentEntry(
          "model_anomaly",
          buildToolCallBudgetReminderBody(budgetWarning.observedCount),
        ),
      ]);
    }
    const warningEvent = runtime.createEvent(
      SessionEventType.ModelAnomalyWarning,
      {
        category: "tool_call_budget",
        severity: "warning",
        observedCount: budgetWarning.observedCount,
        threshold: budgetWarning.threshold,
        warningInjected: budgetWarning.warningInjected,
      },
      options.modelTraceContext,
    );
    await runtime.appendEvent(warningEvent, options.modelTraceContext);
    state.events.push(warningEvent);
  }

  const repeatedWarnings = detectRepeatedToolCallWarnings(
    options.toolCalls,
    state,
    runtime.config.modelAnomalyGuard,
  );
  for (const warning of repeatedWarnings) {
    if (warning.warningInjected) {
      commitTurnRequestEntries(runtime, state.turnRequestState, [
        systemReminderAttachmentEntry(
          "model_anomaly",
          buildRepeatedToolCallReminderBody(warning.toolName, warning.observedCount),
        ),
      ]);
    }
    const warningEvent = runtime.createEvent(
      SessionEventType.ModelAnomalyWarning,
      {
        category: "repeated_tool_call",
        severity: "warning",
        observedCount: warning.observedCount,
        threshold: warning.threshold,
        toolCallId: warning.toolCallId,
        toolName: warning.toolName,
        warningInjected: warning.warningInjected,
      },
      options.modelTraceContext,
    );
    await runtime.appendEvent(warningEvent, options.modelTraceContext);
    state.events.push(warningEvent);
  }

  if (options.results && options.results.length > 0) {
    const failedBreaker = detectRepeatedFailedToolCallBreaker(
      options.toolCalls,
      options.results,
      state,
      state.modelStepCount,
    );
    if (failedBreaker) {
      if (failedBreaker.kind === "break") {
        state.repeatedToolFailureLimitReached = true;
        runtime.logger?.warn("Repeated failing tool-call circuit breaker tripped; disabling tools for final step", {
          event: "model.repeated_failed_tool_breaker.tripped",
          module: "core.runtime",
          observedCount: failedBreaker.observedCount,
          toolCallId: failedBreaker.toolCallId,
          toolName: failedBreaker.toolName,
        });
        commitTurnRequestEntries(runtime, state.turnRequestState, [
          systemReminderAttachmentEntry(
            "model_anomaly",
            buildRepeatedFailedToolCallBreakerReminderBody(
              failedBreaker.toolName,
              failedBreaker.observedCount,
            ),
          ),
        ]);
      } else {
        commitTurnRequestEntries(runtime, state.turnRequestState, [
          systemReminderAttachmentEntry(
            "model_anomaly",
            buildRepeatedFailedToolCallWarnReminderBody(
              failedBreaker.toolName,
              failedBreaker.observedCount,
            ),
          ),
        ]);
      }
    }
  }
}
