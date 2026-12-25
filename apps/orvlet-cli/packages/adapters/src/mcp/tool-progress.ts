import {
  MCP_TOOL_MAX_TOTAL_TIMEOUT_MS,
  type McpCallToolOptions,
  type McpToolProgress,
} from "@orvlet/contracts";

/**
 * Progress handling of one tool call (specs/mcp-tool-progress.md): the absolute hard deadline that
 * progress never extends, and the caller's listener. It spans reconnect and OAuth retry legs.
 */
export interface McpToolCallProgressBudget {
  totalExpiresAt: number;
  onProgress?: (progress: McpToolProgress) => void;
}

export function createMcpToolCallProgressBudget(
  timeoutMs: number,
  options: Pick<McpCallToolOptions, "maxTotalTimeoutMs" | "onProgress">,
): McpToolCallProgressBudget {
  const requested = options.maxTotalTimeoutMs ?? MCP_TOOL_MAX_TOTAL_TIMEOUT_MS;
  const totalMs = Math.max(Math.floor(timeoutMs), Math.floor(requested));
  return {
    totalExpiresAt: Date.now() + totalMs,
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
  };
}

/** Remaining hard budget for the next request leg; at least 1 ms so the SDK still enforces it. */
export function remainingMcpTotalMs(budget: McpToolCallProgressBudget): number {
  return Math.max(1, budget.totalExpiresAt - Date.now());
}

/** Server reports are data: keep only finite numbers and a string message. */
export function parseMcpToolProgress(value: unknown): McpToolProgress | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const { progress, total, message } = record;
  if (typeof progress !== "number" || !Number.isFinite(progress)) return undefined;
  return {
    progress,
    ...(typeof total === "number" && Number.isFinite(total) ? { total } : {}),
    ...(typeof message === "string" ? { message } : {}),
  };
}
