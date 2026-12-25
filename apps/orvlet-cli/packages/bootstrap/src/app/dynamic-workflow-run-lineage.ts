// ============================================================
// Dynamic Workflow Run lineage read (a small view)
// ============================================================
// The two ends of the chain: `resumedFrom` points forward,
// `supersededBy` tells followers to stop themselves. The quick view, list and detail pages should all use these two keys, and the rule is written only once.
// Moved out of dynamic-workflow-run-observation.ts because the file exceeded oxlint's 400-line limit.

import type { RunStatus } from "@orvlet/dynamic-workflow";

/** Only the final view of lineage needs two keys: registry entries `terminal` and journal satisfy it. */
interface SupersedableSettlement {
  status: RunStatus;
  supersededBy?: string;
}

/**
 * The next step: memory takes final priority, journal is secondary; only a properly stopped (superseded) run is meaningful -- in the rest of the states, even
 * loading with this key (which should not happen) reads as absent, without a completed run being painted as "was replaced".
 */
export function supersededByOf(
  entry: { terminal?: SupersedableSettlement } | undefined,
  record: { status?: RunStatus; supersededBy?: string } | undefined,
): string | undefined {
  if (entry?.terminal !== undefined) {
    return entry.terminal.status === "stopped" ? entry.terminal.supersededBy : undefined;
  }
  return record?.status === "stopped" ? record.supersededBy : undefined;
}

/** Both indicators are optional (absence reads as "no such end", while an `undefined` value would give each line a noisy key). */
export function lineageFields(
  resumedFrom: string | undefined,
  supersededBy: string | undefined,
): { resumedFrom?: string; supersededBy?: string } {
  return {
    ...(resumedFrom === undefined ? {} : { resumedFrom }),
    ...(supersededBy === undefined ? {} : { supersededBy }),
  };
}
