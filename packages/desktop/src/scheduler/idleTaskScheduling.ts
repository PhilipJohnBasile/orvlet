// Idle-time tasks in the cron scheduler (specs/idle-time-tasks.md): they are never "missed" (no
// promised time), start one per tick in submission order, and run only in Plan or Ask before changes.
// The Local Host decides admission; this module only orders and shapes what the scheduler does.
import {
  IDLE_TASK_EARLIER_TASK_REASON,
  IDLE_TASK_RECHECK_MS,
  idleTaskDispatchMode,
} from "@orvlet/shared/idle-time-tasks";
import type { OrvletAutomation } from "@orvlet/shared/automation-types";

/** Claimed automations with the idle-time tasks last, oldest submission first; others keep their order. */
export function orderIdleTasksBySubmission(claimed: OrvletAutomation[]): OrvletAutomation[] {
  const idle = claimed.filter((automation) => automation.idleConditions).sort((a, b) => a.createdAt - b.createdAt);
  return [...claimed.filter((automation) => !automation.idleConditions), ...idle];
}

export interface IdleTaskDeferral {
  automationId: string;
  runId: string;
  nextRunAt: number;
  waitReason: string;
}

/**
 * One tick's gate: the first idle-time task passes (null); every later one waits for it and gets
 * its deferral (no run row, checked again a minute later). Other automations always pass.
 */
export function createIdleTaskTickGate(now: number): (automation: OrvletAutomation, runId: string) => IdleTaskDeferral | null {
  let dispatched = false;
  return (automation, runId) => {
    if (!automation.idleConditions) return null;
    if (!dispatched) {
      dispatched = true;
      return null;
    }
    return { automationId: automation.automationId, runId, nextRunAt: now + IDLE_TASK_RECHECK_MS, waitReason: IDLE_TASK_EARLIER_TASK_REASON };
  };
}

/** An idle-time task is dispatched as is (never "missed"); every other automation follows its catch-up policy. */
export function decideClaimedRun<Decision>(
  automation: OrvletAutomation,
  now: number,
  decideMissed: (automation: OrvletAutomation, now: number) => Decision,
): Decision | { kind: "dispatch" } {
  return automation.idleConditions ? { kind: "dispatch" } : decideMissed(automation, now);
}

/** The mode a claimed automation is sent with: idle-time tasks only in Plan or Ask before changes. */
export function idleTaskAwareMode(automation: OrvletAutomation, mode: string | undefined): string | undefined {
  return automation.idleConditions ? idleTaskDispatchMode(automation.mode) : mode;
}
