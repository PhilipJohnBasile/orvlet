import { mcpToolProgressSchema, type McpToolProgressView } from "@orvlet/shared/orvlet-protocol-v4";

/** Reads the running MCP call's progress from the legacy node's raw fields (specs/mcp-tool-progress.md). */
export function readMcpToolProgress(raw: unknown): McpToolProgressView | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const parsed = mcpToolProgressSchema.safeParse((raw as Record<string, unknown>).mcpProgress);
  return parsed.success ? parsed.data : undefined;
}

/** `40%` when the total is known (floored, at most 100%), otherwise the raw count; then the message. */
export function formatMcpProgressLabel(progress: McpToolProgressView): string {
  const amount =
    progress.total !== undefined && progress.total > 0
      ? `${Math.min(100, Math.max(0, Math.floor((progress.progress / progress.total) * 100)))}%`
      : String(progress.progress);
  return progress.message ? `${amount} · ${progress.message}` : amount;
}

export function McpToolProgressLabel({
  progress,
  running,
}: {
  progress: McpToolProgressView | undefined;
  running: boolean;
}) {
  if (!running || !progress) return null;
  return (
    <span
      className="min-w-0 truncate tabular-nums text-foreground-subtle"
      data-testid="mcp-tool-progress"
    >
      {formatMcpProgressLabel(progress)}
    </span>
  );
}
