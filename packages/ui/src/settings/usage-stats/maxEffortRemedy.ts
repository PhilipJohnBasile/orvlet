// The max-effort usage warning's one-click remedy (row 2782, specs/model-cost-and-budgets.md "Usage
// attribution"): the workspace's remembered new-task choice is moved to the model's lowest declared
// reasoning level, with Undo restoring the previous choice. Pure helpers, tested without a DOM.

/**
 * The level a "maximum effort" warning should offer: the model's first declared level (the lowest in
 * every model that declares its levels in intensity order), unless the remembered choice already is
 * that level or the model offers only one level.
 */
export function cheaperReasoningLevel(
  levels: readonly string[],
  current: string | undefined,
): string | null {
  const lowest = levels[0];
  if (!lowest) return null;
  if (current === lowest) return null;
  return lowest;
}
