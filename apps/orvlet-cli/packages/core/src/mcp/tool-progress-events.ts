import { SessionEventType, type McpToolProgress } from "@orvlet/contracts";
import type { ToolExecutionContext } from "../tool/types.js";

/** One event per window; a report that reaches its total is always sent (specs/mcp-tool-progress.md). */
export const MCP_PROGRESS_EVENT_INTERVAL_MS = 250;
export const MCP_PROGRESS_MESSAGE_MAX_CHARS = 200;

/** Trims the server's message and drops non-finite numbers; returns undefined for an unusable report. */
export function normalizeMcpProgressReport(report: McpToolProgress): McpToolProgress | undefined {
  if (!Number.isFinite(report.progress)) return undefined;
  const message =
    typeof report.message === "string"
      ? truncateUtf16(report.message.trim(), MCP_PROGRESS_MESSAGE_MAX_CHARS)
      : "";
  return {
    progress: report.progress,
    ...(typeof report.total === "number" && Number.isFinite(report.total) ? { total: report.total } : {}),
    ...(message ? { message } : {}),
  };
}

/** Cuts to `max` UTF-16 code units (the protocol schema's unit) without splitting a surrogate pair. */
function truncateUtf16(value: string, max: number): string {
  if (value.length <= max) return value;
  const end = /[\uD800-\uDBFF]/.test(value.charAt(max - 1)) ? max - 1 : max;
  return value.slice(0, end);
}

/**
 * Turns a running MCP call's progress reports into transient `tool_call_progress` events. A failing
 * event sink is ignored: progress display never fails the call.
 */
export function createMcpProgressReporter(
  context: Pick<ToolExecutionContext, "emitEvent" | "sessionId" | "turnId" | "traceId" | "toolCallId">,
  toolName: string,
): (report: McpToolProgress) => void {
  let lastSentAt = Number.NEGATIVE_INFINITY;
  // Only the first completing report bypasses the throttle, so `progress >= total` cannot flood.
  let completeSent = false;
  return (report) => {
    const emit = context.emitEvent;
    if (!emit) return;
    const normalized = normalizeMcpProgressReport(report);
    if (!normalized) return;
    const now = Date.now();
    const complete = normalized.total !== undefined && normalized.progress >= normalized.total;
    const bypass = complete && !completeSent;
    if (!bypass && now - lastSentAt < MCP_PROGRESS_EVENT_INTERVAL_MS) return;
    if (complete) completeSent = true;
    lastSentAt = now;
    const event = {
      id: crypto.randomUUID() as never,
      sessionId: context.sessionId,
      turnId: context.turnId,
      type: SessionEventType.ToolCallProgress,
      timestamp: new Date(now),
      traceId: context.traceId,
      sequenceNumber: 0,
      payload: {
        toolCallId: context.toolCallId as never,
        toolName,
        mcpProgress: normalized,
      },
    };
    void Promise.resolve()
      .then(() => emit(event))
      .catch(() => undefined);
  };
}
