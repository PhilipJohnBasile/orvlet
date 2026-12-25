// specs/agent-drafted-feedback-report-v153-row-1383.md: trusted guidance from executed results.
import { CoreErrorType } from "@orvlet/contracts";
import { APP_CONTROL_TOOL_NAMES } from "@orvlet/shared";
import {
  systemReminderAttachmentEntry,
  type RuntimeAttachmentEntry,
} from "../../agent/message-history.js";
import type { ToolExecutionResult } from "../../tool/types.js";
import { isErrorForToolResult } from "../helpers/tool-result.js";

const FAILURE_THRESHOLD = 3;
const REMINDER =
  "Several consecutive tool calls in this task failed. In your next response, briefly explain the failures and ask the user whether they would like you to prepare a local feedback report for review. Wait for their agreement before calling app_draft_feedback_report. Do not draft it yet, open a browser, submit an issue, or claim anything was sent. If they agree, use the normal feedback tool and its approval flow.";
const EXCLUDED_ERROR_TYPES: ReadonlySet<string> = new Set([
  CoreErrorType.PermissionDenied,
  CoreErrorType.PermissionEscalation,
  CoreErrorType.PermissionTimeout,
  CoreErrorType.ToolCancelled,
  CoreErrorType.TurnCancelled,
  CoreErrorType.Cancelled,
  CoreErrorType.ToolNotFound,
  CoreErrorType.ToolMaxCalls,
  CoreErrorType.InvalidInput,
]);

export interface FeedbackReportReminderState {
  consecutiveFailures: number;
  reminded: boolean;
  observedToolCallIds: Set<string>;
}

interface FeedbackReportReminderOwner {
  offeredToolNames?: ReadonlySet<string>;
  turnAbortSignal: AbortSignal;
  feedbackReportReminder?: FeedbackReportReminderState;
}

/** The turn owns this state; no tool text or additional accepted-result queue is retained. */
export function feedbackReportReminderEntry(
  owner: FeedbackReportReminderOwner,
  results: readonly ToolExecutionResult[],
): RuntimeAttachmentEntry | undefined {
  if (
    owner.turnAbortSignal.aborted ||
    !owner.offeredToolNames?.has(APP_CONTROL_TOOL_NAMES.draftFeedbackReport)
  ) {
    if (owner.feedbackReportReminder) owner.feedbackReportReminder.consecutiveFailures = 0;
    return undefined;
  }
  const state = (owner.feedbackReportReminder ??= {
    consecutiveFailures: 0,
    reminded: false,
    observedToolCallIds: new Set<string>(),
  });
  if (state.reminded) return undefined;
  for (const result of results) {
    if (state.observedToolCallIds.has(result.toolCallId)) continue;
    state.observedToolCallIds.add(result.toolCallId);
    const excluded =
      result.executionStarted !== true ||
      result.toolName === APP_CONTROL_TOOL_NAMES.draftFeedbackReport ||
      EXCLUDED_ERROR_TYPES.has(result.error?.type ?? "") ||
      result.error?.code === "TOOL_CANCELLED" ||
      result.error?.type === "AbortError";
    state.consecutiveFailures =
      !excluded && isErrorForToolResult(result)
        ? Math.min(state.consecutiveFailures + 1, FAILURE_THRESHOLD)
        : 0;
  }
  if (state.consecutiveFailures < FAILURE_THRESHOLD) return undefined;
  state.reminded = true;
  return systemReminderAttachmentEntry("feedback_report_offer", REMINDER);
}
