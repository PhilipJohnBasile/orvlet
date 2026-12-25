/**
 * Dry-run cost cap (row 2738), after the owner's `bq_guard.py` semantics: estimate a metered call before
 * running it, refuse above the cap, and never run when the estimate itself fails.
 */
export const DEFAULT_COST_CAP_BYTES = 1_000_000_000;

export type CostGuardResult<T> =
  | { status: "ran"; estimate: number; value: T }
  | { status: "refused"; estimate: number; cap: number; reason: string }
  | { status: "estimate_failed"; reason: string };

export async function runWithCostCap<T>(
  estimate: () => Promise<number>,
  run: () => Promise<T>,
  cap = DEFAULT_COST_CAP_BYTES,
  /** A confirmation amount at least equal to the estimate lets a call above the cap run (row 2738). */
  confirmAmount?: number,
): Promise<CostGuardResult<T>> {
  let cost: number;
  try {
    cost = await estimate();
  } catch (error) {
    return { status: "estimate_failed", reason: `The dry run failed, so nothing was run: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!Number.isFinite(cost) || cost < 0) return { status: "estimate_failed", reason: "The dry run returned no usable estimate, so nothing was run." };
  if (cost > cap && !(confirmAmount !== undefined && Number.isFinite(confirmAmount) && confirmAmount >= cost)) return { status: "refused", estimate: cost, cap, reason: `Estimated ${cost} exceeds the cap of ${cap}; nothing was run.` };
  return { status: "ran", estimate: cost, value: await run() };
}
