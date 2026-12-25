import type { SettleDecision } from "@orvlet/shared/workspace-settle";

/** The keys that went from live to settled between two derivations. The first derivation only records the state. */
export function newlySettledKeys(previous: ReadonlyMap<string, boolean> | null, decisions: ReadonlyMap<string, SettleDecision>): string[] {
  if (previous === null) return [];
  const keys: string[] = [];
  for (const [key, decision] of decisions) if (decision.settled === true && previous.get(key) === false) keys.push(key);
  return keys;
}
