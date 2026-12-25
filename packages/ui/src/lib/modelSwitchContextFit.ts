/**
 * Whether a model switch needs compaction first (specs/model-context-compaction.md, "Switching to
 * a smaller model"; ledger row 1648). The runtime makes the real decision with its own estimate;
 * the composer only offers the choice before the switch so the user can keep the current model.
 */

/** The new model's usable input, like the runtime's limit (output reserve and buffer removed). */
export function estimateModelInputLimit(contextWindow: number): number {
  const outputReserve = Math.min(21_000, Math.floor(contextWindow / 4));
  const buffer = Math.min(13_000, Math.floor(contextWindow / 8));
  return Math.max(1, contextWindow - outputReserve - buffer);
}

export type ModelSwitchContextFitPlan =
  | { kind: "fits" }
  | { kind: "unknown" }
  | { kind: "compact_first"; usedTokens: number; targetLimit: number };

export function planModelSwitchContextFit(input: {
  usedTokens: number | null | undefined;
  targetContextWindow: number | null | undefined;
}): ModelSwitchContextFitPlan {
  const used = input.usedTokens;
  const window = input.targetContextWindow;
  if (!used || used <= 0 || !window || window <= 0) return { kind: "unknown" };
  const targetLimit = estimateModelInputLimit(window);
  return used > targetLimit ? { kind: "compact_first", usedTokens: used, targetLimit } : { kind: "fits" };
}
