// Count distinct text surfaces once when a command or failure is repeated in a card.
export function countMaskedSurfaces(surfaces: readonly (readonly [string, number])[]): number {
  return [...new Map(surfaces).values()].reduce((total, count) => total + count, 0);
}
