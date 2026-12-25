// Nearest supported reasoning level (specs/reasoning-nearest-level.md, ledger row 2556).

/** Known level names from least to most effort; names on the same rung share a rank. */
const LEVEL_RANK: Readonly<Record<string, number>> = {
  none: 0,
  off: 0,
  disabled: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

function rankOf(level: string): number | undefined {
  return LEVEL_RANK[level.trim().toLowerCase()];
}

/**
 * The supported level closest to the requested one. An exact match wins; otherwise the smallest
 * rank distance, and a tie goes to the lower level. Returns undefined when the requested level or
 * every supported level has no known rank (the caller then refuses as before).
 */
export function nearestReasoningLevel(requested: string, supported: readonly string[]): string | undefined {
  if (supported.includes(requested)) return requested;
  const target = rankOf(requested);
  if (target === undefined) return undefined;
  let best: { level: string; rank: number } | undefined;
  for (const level of supported) {
    const rank = rankOf(level);
    if (rank === undefined) continue;
    const distance = Math.abs(rank - target);
    if (
      !best ||
      distance < Math.abs(best.rank - target) ||
      (distance === Math.abs(best.rank - target) && rank < best.rank)
    ) {
      best = { level, rank };
    }
  }
  return best?.level;
}
