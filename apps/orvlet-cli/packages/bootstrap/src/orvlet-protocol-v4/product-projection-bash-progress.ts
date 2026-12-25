import {
  executionOutputPreviewSchema,
  mcpToolProgressSchema,
  type ConversationDelta,
  type ToolCallRow,
} from "@orvlet/shared/orvlet-protocol-v4";
import {
  SessionEventType,
  type SessionEvent,
  type ToolCallProgressPayload,
  type ToolCallStartedPayload,
} from "@orvlet/contracts";

/** MCP progress updates a running MCP tool row; output progress may only be updated for a running Bash; do not create lines, and do not resume final or background tasks. */
export function projectToolActivity(
  event: SessionEvent,
  row: ToolCallRow | undefined,
): ConversationDelta[] {
  if (!row) return [];
  if (event.type === SessionEventType.ToolCallStarted) {
    const payload = event.payload as ToolCallStartedPayload;
    return [
      {
        op: "row.upserted",
        row: {
          ...row,
          status: "running",
          startedAt: event.timestamp.getTime(),
          ...(payload.display?.kind === "mcp_tool" ? { display: payload.display } : {}),
        },
      },
    ];
  }
  const payload = event.payload as ToolCallProgressPayload;
  if (payload.mcpProgress !== undefined) {
    // MCP progress (specs/mcp-tool-progress.md): only a running MCP tool row, only a valid report.
    // The Agent tool reports that a launch is waiting for a free subagent slot the same way
    // (specs/subagent-limits.md, "Waiting launches").
    if (row.status !== "running" || (row.display?.kind !== "mcp_tool" && row.toolName !== "Agent")) return [];
    const progress = mcpToolProgressSchema.safeParse(payload.mcpProgress);
    if (!progress.success) return [];
    return [{ op: "row.upserted", row: { ...row, mcpProgress: progress.data } }];
  }
  if (row.toolName !== "Bash" || row.status !== "running" || row.backgrounded) return [];
  const parsed = executionOutputPreviewSchema.safeParse(
    (event.payload as ToolCallProgressPayload).outputPreview,
  );
  if (!parsed.success) return [];
  return [{ op: "row.upserted", row: { ...row, outputPreview: parsed.data } }];
}

/** Unified cleanup of the preview in the projection transaction, covering result/error, stop, rollback, and round. */
export function clearSettledOutputPreviews(deltas: ConversationDelta[]): ConversationDelta[] {
  return deltas.map((delta) => {
    if (
      (delta.op !== "row.upserted" && delta.op !== "row.appended") ||
      delta.row.kind !== "toolCall" ||
      (!delta.row.outputPreview && !delta.row.mcpProgress) ||
      (delta.row.status === "running" && !delta.row.backgrounded)
    )
      return delta;
    const { outputPreview: _preview, mcpProgress: _progress, ...row } = delta.row;
    return { ...delta, row };
  });
}
