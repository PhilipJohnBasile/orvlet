// specs/provider-neutral-models.md "Waiting for the first token": pure timing for the loading row
// shown while a model request has not streamed its first token.

/** Waits shorter than this keep the plain spinner, so brief cloud requests do not flicker. */
export const MODEL_WAIT_STATUS_DELAY_MS = 2_000;

/**
 * Whole elapsed milliseconds to show for a wait that started at `startedAt` (host time), or
 * `null` while the status should stay hidden. A start in the future (clock skew) counts as zero.
 */
export function resolveModelWaitElapsedMs(startedAt: number, now: number): number | null {
  if (!Number.isFinite(startedAt) || !Number.isFinite(now)) return null;
  const elapsedMs = Math.max(0, now - startedAt);
  if (elapsedMs < MODEL_WAIT_STATUS_DELAY_MS) return null;
  return Math.floor(elapsedMs / 1_000) * 1_000;
}

/** Delay until the next whole-second change of the displayed value (or until it first appears). */
export function nextModelWaitTickDelayMs(startedAt: number, now: number): number {
  const elapsedMs = Math.max(0, now - startedAt);
  if (elapsedMs < MODEL_WAIT_STATUS_DELAY_MS) return MODEL_WAIT_STATUS_DELAY_MS - elapsedMs;
  return 1_000 - (elapsedMs % 1_000);
}
