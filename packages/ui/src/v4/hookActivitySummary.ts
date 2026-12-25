// Per-turn hook activity summary (specs/conversation-actions.md "Hook activity").
import type { HookInvocationRow } from "@orvlet/shared/orvlet-protocol-v4";

export interface HookActivitySummary {
  ran: number;
  blocked: number;
  failed: number;
}

/** Counts hooks that ran in a turn and how many blocked or failed (timeouts count as failed). */
export function summarizeHookActivity(rows: readonly HookInvocationRow[]): HookActivitySummary {
  const summary: HookActivitySummary = { ran: 0, blocked: 0, failed: 0 };
  for (const row of rows) {
    for (const execution of row.executions) {
      if (!execution.didExecute) continue;
      summary.ran += 1;
      if (execution.state === "running" || execution.outcome === "cancelled") continue;
      if (execution.outcome === "blocked") summary.blocked += 1;
      else if (
        execution.outcome === "timed_out" ||
        execution.outcome === "failed" ||
        execution.state === "failed"
      ) {
        summary.failed += 1;
      }
    }
  }
  return summary;
}
