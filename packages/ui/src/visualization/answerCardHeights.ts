// The height of the last finished answer card of each type in this window (row 1946). A streaming
// skeleton reserves that measured height instead of a generic estimate, so the next card of a type
// replaces its skeleton in place. Memory only; a fresh window falls back to the measured constants.
const lastCardHeightByType = new Map<string, number>();
let lastCardHeight: number | undefined;

export function recordAnswerCardHeight(type: string, heightPx: number): void {
  if (!Number.isFinite(heightPx) || heightPx <= 0) return;
  const rounded = Math.round(heightPx);
  lastCardHeightByType.set(type, rounded);
  lastCardHeight = rounded;
}

/** The last finished card of any type: a better estimate than nothing for a type not seen yet. */
export function recallAnyAnswerCardHeight(): number | undefined {
  return lastCardHeight;
}

export function recallAnswerCardHeight(type: string): number | undefined {
  return lastCardHeightByType.get(type);
}

export function clearAnswerCardHeightsForTests(): void {
  lastCardHeightByType.clear();
  lastCardHeight = undefined;
}
