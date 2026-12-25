// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Gemma 4 <unused*> reserved-slot token layout (row #3415, specs/council-cpu-training-residency-gates.md).

/**
 * Real Gemma 4 <unused*> layout (tokenizer.json of the E2B, E4B, 12B and 26B-A4B checkpoints, verified 2026-12-11):
 * six non-contiguous runs, so no single base offset can address them.
 */
export const GEMMA4_UNUSED_SLOT_RUNS = [
  { firstSlot: 0, lastSlot: 39, firstTokenId: 6 },
  { firstSlot: 40, lastSlot: 84, firstTokenId: 53 },
  { firstSlot: 85, lastSlot: 85, firstTokenId: 99 },
  { firstSlot: 86, lastSlot: 88, firstTokenId: 102 },
  { firstSlot: 89, lastSlot: 2_967, firstTokenId: 256_001 },
  { firstSlot: 2_968, lastSlot: 6_226, firstTokenId: 258_885 },
] as const;

export function gemma4UnusedSlotTokenId(slot: number): number | null {
  for (const run of GEMMA4_UNUSED_SLOT_RUNS) {
    if (slot >= run.firstSlot && slot <= run.lastSlot) return run.firstTokenId + (slot - run.firstSlot);
  }
  return null;
}

/** Builds the slot -> token ID map from a tokenizer vocabulary (token string -> ID). */
export function resolveUnusedSlotTokenIds(vocab: Readonly<Record<string, number>>): Map<number, number> {
  const slots = new Map<number, number>();
  for (const [token, id] of Object.entries(vocab)) {
    const match = /^<unused(\d+)>$/u.exec(token);
    if (match && Number.isInteger(id)) slots.set(Number(match[1]), id);
  }
  return slots;
}

/** Slot -> token ID: the tokenizer map wins, then an explicit contiguous base, then the built-in Gemma 4 layout. */
export function resolveReservedSlotTokenId(slot: number, map?: ReadonlyMap<number, number>, base?: number): number | null {
  if (map) return map.get(slot) ?? null;
  return base !== undefined ? base + slot : gemma4UnusedSlotTokenId(slot);
}
