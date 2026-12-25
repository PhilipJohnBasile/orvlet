// ============================================================
// workflowRuns reducer slice
// ============================================================
// Extracted from workflow-runs-reducer.ts to address max-lines; the main reducer only keeps the switch dispatch.
// The `concurrency-changed` rule lives here. Same discipline as the main reducer: pure function, no clock — based on the event.
// `cooldownMs` is a relative duration; the UI computes the deadline from the moment it was received.

import {
  WORKFLOW_RUNS_LIMITS,
  type WorkflowRunConcurrency,
  type WorkflowRunState,
} from "./workflow-runs.js";

/** Values of `reason` in the event: the bar may freely recover to the ceiling — not cooled, it keeps the old cooldown. */
const CONCURRENCY_IDLE_RESET_REASON = "idle_reset";

/**
 * `concurrency-changed` → `run.concurrency`.
 *
 * The ceiling is the maximum ever seen by this run; the `previous` / `next` fields of the event do not carry it.
 * The bar starts at the ceiling, so for the first event `previous` is the ceiling; only in a non-decreasing
 * sequence is it also the highest value). `cooldownMs` only carries a Retry-After when present on the rate limit;
 * `idle_reset` clears it. `next` is not read (absent) / the value only rises: with no cap there is nothing to show.
 *
 * `limit` is this run's own value (`run-started` has nothing to do with a change in the shell — whether the controller lowers
 * or releases a provider key, this time we will not change the user run's fixed limit).
 */
export function reduceConcurrencyChanged(
  run: WorkflowRunState,
  payload: Record<string, unknown>,
): WorkflowRunState {
  const next = positiveInteger(payload.next);
  if (next === undefined) return run;
  const previous = positiveInteger(payload.previous) ?? next;
  const ceiling = Math.max(run.concurrency?.ceiling ?? 0, previous, next);
  const key = nonEmptyString(payload.key);
  const limit = run.concurrency?.limit;
  const cooldownMs =
    payload.reason === CONCURRENCY_IDLE_RESET_REASON
      ? undefined
      : nonNegativeInteger(payload.cooldownMs);
  const concurrency: WorkflowRunConcurrency = {
    ...(key === undefined || key.length > WORKFLOW_RUNS_LIMITS.maxConcurrencyKeyLength
      ? {}
      : { key }),
    cap: next,
    ceiling,
    ...(limit === undefined ? {} : { limit }),
    ...(cooldownMs === undefined ? {} : { cooldownMs }),
  };
  return { ...run, concurrency };
}

/**
 * `run-started` → `run.concurrency.limit`: this run's **own** value combines
 * `caps.maxConcurrency` and the `concurrencyCeiling` at CLI mount time (the ceiling is a process fact,
 * not engine state, so CLI carries it, same precedent as `resumedFrom`).
 *
 * Only note when `maxConcurrency < ceiling`: running at the ceiling is like the previous value; the key is not very important.
 * Old CLI does not send `concurrencyCeiling`; if you don't read the ceiling, you can't judge whether the run is under pressure — nothing is changed.
 *
 * The bar side (`cap` / `key` / `cooldownMs`) remains: a resume will send another
 * `run-started` for the same runId, and something under pressure in the process may have learned a cap, covering it with a ceiling;
 * reading the number back to a false value `ceiling` — not just rise, same water-level rule as `reduceConcurrencyChanged`.
 */
export function reduceRunStartedConcurrency(
  run: WorkflowRunState,
  payload: Record<string, unknown>,
): WorkflowRunState {
  const limit = positiveInteger(plainRecord(payload.caps)?.maxConcurrency);
  const readCeiling = positiveInteger(payload.concurrencyCeiling);
  const ceiling =
    readCeiling !== undefined && readCeiling <= WORKFLOW_RUNS_LIMITS.maxConcurrencyCeiling
      ? readCeiling
      : undefined;
  // The ceiling itself is a single value (`run.concurrencyCeiling`): the "plane layer" setup must know where it stops, and
  // A run at the ceiling has no `concurrency`; not read, not known — same degradation rule as subagentModel.
  const withCeiling =
    ceiling === undefined || run.concurrencyCeiling === ceiling
      ? run
      : { ...run, concurrencyCeiling: ceiling };
  if (limit === undefined || ceiling === undefined || limit >= ceiling) return withCeiling;
  const existing = withCeiling.concurrency;
  const concurrency: WorkflowRunConcurrency = {
    // Without a shared bar count, cap starts from the ceiling — the bar starts from there in reduceConcurrencyChanged
    // The basis for the guidance ceiling).
    ...(existing ?? { cap: ceiling }),
    ceiling: Math.max(existing?.ceiling ?? 0, ceiling),
    limit,
  };
  return { ...withCeiling, concurrency };
}

/**
 * Remove `concurrency.cooldownMs` (run finished: nothing more will be sent, so cooldown has no object).
 * Return it as it was — same as the main reducer with `withoutPendingQuestions`. Keep cap / ceiling:
 * they are historical facts of this run.
 */
export function withoutCooldown(run: WorkflowRunState): WorkflowRunState {
  if (run.concurrency?.cooldownMs === undefined) return run;
  const { cooldownMs: _expired, ...rest } = run.concurrency;
  return { ...run, concurrency: rest };
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
