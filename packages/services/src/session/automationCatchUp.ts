// Missed scheduled runs (specs/scheduled-tasks.md "Missed runs and the catch-up policy"). Pure:
// the scheduler decides with this function and then performs the effect through AutomationRepo.
import { isAutomationCatchUpPolicy, type OrvletAutomation, type OrvletAutomationCatchUpPolicy } from "@orvlet/shared";
import { computeAutomationNextRunAt, isOneShotAutomation } from "#src/session/automationCron.js";

/** An occurrence first seen more than this long after its time is missed, not just late. */
export const MISFIRE_GRACE_MS = 5 * 60_000;
/** `run-once` catches up only a missed occurrence at most this old; older ones are discarded. */
export const CATCH_UP_WINDOW_MS = 7 * 24 * 60 * 60_000;

export type MissedRunDecision =
  /** Not missed: dispatch it as an ordinary scheduled run. */
  | { kind: "dispatch" }
  /** `run-once`: dispatch one run now for the missed occurrence. */
  | { kind: "catch-up"; scheduledAt: number }
  /** `skip` / `ask`: record a skipped run and move on. */
  | {
      kind: "skip";
      scheduledAt: number;
      nextRunAt: number | null;
      /** One-shot: completed without running. */
      finalize: boolean;
      /** `ask`: remember the occurrence so the user can still run it. */
      markMissed: boolean;
      /**
       * `ask`: the time the "Missed at" notice shows, the most recent missed occurrence (not the
       * oldest, which `scheduledAt` records in run history). null for `skip`.
       */
      missedRunAt: number | null;
      /** `run-once` past the catch-up window: discarded, not run. */
      expired?: true;
    };

export function resolveCatchUpPolicy(
  automation: Pick<OrvletAutomation, "catchUpPolicy">,
): OrvletAutomationCatchUpPolicy {
  return automation.catchUpPolicy ?? "run-once";
}

/** Whether a claimed occurrence was missed (first attempt only; a retry is never "missed"). */
export function isMissedOccurrence(
  automation: Pick<OrvletAutomation, "nextRunAt" | "dispatchAttempts">,
  now: number,
): boolean {
  return (
    automation.dispatchAttempts === 0 &&
    automation.nextRunAt != null &&
    automation.nextRunAt <= now - MISFIRE_GRACE_MS
  );
}

export function decideMissedAutomationRun(
  automation: Pick<
    OrvletAutomation,
    "nextRunAt" | "dispatchAttempts" | "catchUpPolicy" | "cronExpr" | "scheduleRule" | "recurring" | "maxRuns"
  >,
  now: number,
): MissedRunDecision {
  if (!isMissedOccurrence(automation, now)) return { kind: "dispatch" };
  const scheduledAt = automation.nextRunAt!;
  const policy = resolveCatchUpPolicy(automation);
  const finalize = isOneShotAutomation(automation);
  if (policy === "run-once") {
    const latest = latestMissedOccurrence(automation, scheduledAt, now);
    if (latest >= now - CATCH_UP_WINDOW_MS) return { kind: "catch-up", scheduledAt: latest };
    return {
      kind: "skip",
      scheduledAt,
      nextRunAt: finalize ? null : computeAutomationNextRunAt(automation, now),
      finalize,
      markMissed: false,
      missedRunAt: null,
      expired: true,
    };
  }
  const markMissed = policy === "ask";
  return {
    kind: "skip",
    scheduledAt,
    nextRunAt: finalize ? null : computeAutomationNextRunAt(automation, now),
    finalize,
    markMissed,
    missedRunAt: markMissed ? (finalize ? scheduledAt : latestMissedOccurrence(automation, scheduledAt, now)) : null,
  };
}

/**
 * The most recent occurrence at or before `now` that the schedule would have produced after
 * `missedAt` (the one a catch-up run stands for). Falls back to `missedAt`.
 */
export function latestMissedOccurrence(
  automation: Pick<OrvletAutomation, "cronExpr" | "scheduleRule">,
  missedAt: number,
  now: number,
  limit = 10_000,
): number {
  let latest = missedAt;
  // Start near `now`: walking every occurrence from `missedAt` stopped at `limit` for a frequent
  // schedule missed for long (every minute for a week) and reported a stale time. Probe back from
  // `now` with a doubling window until it contains an occurrence after `missedAt`.
  let cursor = missedAt;
  for (let span = 60_000; now - span > missedAt; span *= 2) {
    const probe = now - span;
    const next = computeAutomationNextRunAt(automation, probe);
    if (next !== null && next > probe && next <= now) {
      cursor = probe;
      break;
    }
  }
  for (let index = 0; index < limit; index += 1) {
    const next = computeAutomationNextRunAt(automation, cursor);
    if (next === null || next > now || next <= cursor) break;
    latest = next;
    cursor = next;
  }
  return latest;
}

/** Create/update validation: the only stored policies, and `missedRunAt` may only be cleared. */
export function assertValidCatchUpParams(params: { catchUpPolicy?: unknown; missedRunAt?: unknown }): void {
  if (params.catchUpPolicy !== undefined && !isAutomationCatchUpPolicy(params.catchUpPolicy)) {
    throw new Error(`Invalid missed-run policy: ${String(params.catchUpPolicy)}`);
  }
  if (params.missedRunAt !== undefined && params.missedRunAt !== null) {
    throw new Error("missedRunAt can only be cleared.");
  }
}
