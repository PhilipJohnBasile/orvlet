// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3195: the palette remembers which threads you pick and ranks them by how recently and how often. Each pick
// is a point that fades with a half-life of a week, so a thread opened often this week outranks one opened once
// last month; threads never picked keep the order they had. Kept in this device's local storage. Pure apart
// from the storage handle.
export const COMMAND_CENTER_PICKS_KEY = "orvlet-command-center-picks:v1";
const HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 200;

interface PickEntry {
  key: string;
  /** Decayed points as of `at`. */
  score: number;
  at: number;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function storage(): StorageLike | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function pickKey(workspaceKey: string, taskId: string): string {
  return `${workspaceKey}\u0000${taskId}`;
}

function decayed(entry: PickEntry, now: number): number {
  return entry.score * Math.pow(0.5, Math.max(0, now - entry.at) / HALF_LIFE_MS);
}

export function readPicks(store: StorageLike | null = storage()): PickEntry[] {
  if (!store) return [];
  try {
    const parsed: unknown = JSON.parse(store.getItem(COMMAND_CENTER_PICKS_KEY) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is PickEntry => typeof entry === "object" && entry !== null && typeof (entry as PickEntry).key === "string" && Number.isFinite((entry as PickEntry).score) && Number.isFinite((entry as PickEntry).at))
      : [];
  } catch {
    return [];
  }
}

export function recordPick(key: string, now = Date.now(), store: StorageLike | null = storage()): void {
  if (!store) return;
  const entries = readPicks(store);
  const existing = entries.find((entry) => entry.key === key);
  const next: PickEntry = { key, score: (existing ? decayed(existing, now) : 0) + 1, at: now };
  const kept = [...entries.filter((entry) => entry.key !== key), next]
    .sort((left, right) => decayed(right, now) - decayed(left, now))
    .slice(0, MAX_ENTRIES);
  try {
    store.setItem(COMMAND_CENTER_PICKS_KEY, JSON.stringify(kept));
  } catch {
    // A blocked store keeps nothing; the order falls back to recency.
  }
}

/** Orders `items` by remembered picks (highest first); items with equal or no points keep their order. */
export function rankByPicks<T>(items: readonly T[], keyOf: (item: T) => string, now = Date.now(), store: StorageLike | null = storage()): T[] {
  const scores = new Map(readPicks(store).map((entry) => [entry.key, decayed(entry, now)]));
  return items
    .map((item, index) => ({ item, index, score: scores.get(keyOf(item)) ?? 0 }))
    .sort((left, right) => (right.score - left.score) || left.index - right.index)
    .map((entry) => entry.item);
}
