import { useEffect, useState } from "react";

/** The natural tick cadence: second-level text changes only when it moves by a whole unit. */
export const NOW_TICKER_INTERVAL_MS = 1_000;

/**
 * Only one `active` may advance to "now".
 *
 * Why not push updates directly: one reason is to avoid the provider requesting **an exact moment**; driven by the event,
 * readers would otherwise stop receiving the second number at that moment. The timer runs only when there is a countdown; a change in `active` re-triggers
 * "now", so it does not start out of sync with the wait time of WorkflowRunPendingQuestionsSection.
 * Only the 30-second granularity falls on the second — this is the tick.
 */
export function useNowTicker(active: boolean, intervalMs: number = NOW_TICKER_INTERVAL_MS): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [active, intervalMs]);
  return now;
}
