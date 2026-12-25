import { ModelRetryBudget } from "@orvlet/contracts";

/**
 * Retry budget notes.
 *
 * Not a limit. **Only** relief for transient failure conditions: after each attempt cycle and failure, the runner has the "can I try again?" two gates;
 * the curve (2s→60s, jitter, Retry-After priority, `isRetryableFailure` classification,
 * `emittedRetryBoundaryEvent` no retry, the full retry and compact path unchanged.
 */

/** In the event state, `maxAttempts` guards against Infinity being treated as "unlimited"; 0 is not a valid count). */
export const UNBOUNDED_RETRY_MAX_ATTEMPTS = 0;

export function isUnboundedRetryBudget(budget: ModelRetryBudget | undefined): boolean {
  return budget === ModelRetryBudget.Unbounded;
}

/** One attempt and no transport retry (review requests, specs/model-routing-and-review-loops.md). */
export function isSingleAttemptRetryBudget(budget: ModelRetryBudget | undefined): boolean {
  return budget === ModelRetryBudget.Single;
}

/** Whether another attempt can be made after a failure (equivalent to the existing `retryBudgetAttempt < maxAttempts`; true when unbounded). */
export function retryBudgetAllows(
  budget: ModelRetryBudget | undefined,
  retryBudgetAttempt: number,
  maxAttempts: number,
): boolean {
  if (isSingleAttemptRetryBudget(budget)) return false;
  return isUnboundedRetryBudget(budget) || retryBudgetAttempt < maxAttempts;
}

/** Whether the attempt loop should continue (equivalent to the existing condition `attempt <= loopMaxAttempts`; true when unbounded). */
export function retryAttemptLoopContinues(
  budget: ModelRetryBudget | undefined,
  attempt: number,
  loopMaxAttempts: number,
): boolean {
  if (isSingleAttemptRetryBudget(budget)) return attempt <= 1;
  return isUnboundedRetryBudget(budget) || attempt <= loopMaxAttempts;
}

/** Writes maxAttempts into the state event / log: the unbounded guard prevents it from going below 0. */
export function retryBudgetMaxAttempts(
  budget: ModelRetryBudget | undefined,
  maxAttempts: number,
): number {
  if (isSingleAttemptRetryBudget(budget)) return 1;
  return isUnboundedRetryBudget(budget) ? UNBOUNDED_RETRY_MAX_ATTEMPTS : maxAttempts;
}
