// Why a due scheduled time must not start a run now (ledger row 1781; specs/scheduled-tasks.md, "Skipped
// runs"): the task's previous run is still going, or too many scheduled runs are going at once. The
// scheduler records such a time as a skipped run with this reason instead of starting another task.
import {
  AUTOMATION_CONCURRENCY_LIMIT_REASON,
  AUTOMATION_MAX_CONCURRENT_RUNS,
  AUTOMATION_PREVIOUS_RUN_STILL_GOING_REASON,
  type OrvletAutomation,
  type OrvletAutomationSkipKind,
} from "@orvlet/shared";

export interface OverlapSkip {
  reason: string;
  kind: Extract<OrvletAutomationSkipKind, "previous-run-going" | "concurrency-limit">;
}

/**
 * Only a recurring task is skipped: a one-time task has no later occurrence to wait for, so it starts.
 * An idle-time task is admitted by the Host's own checks (`specs/idle-time-tasks.md`).
 */
export function decideOverlapSkip(
  automation: Pick<OrvletAutomation, "recurring" | "idleConditions">,
  going: { forAutomation: number; total: number },
): OverlapSkip | null {
  if (!automation.recurring || automation.idleConditions !== undefined) return null;
  if (going.forAutomation > 0) return { reason: AUTOMATION_PREVIOUS_RUN_STILL_GOING_REASON, kind: "previous-run-going" };
  if (going.total >= AUTOMATION_MAX_CONCURRENT_RUNS) return { reason: AUTOMATION_CONCURRENCY_LIMIT_REASON, kind: "concurrency-limit" };
  return null;
}
