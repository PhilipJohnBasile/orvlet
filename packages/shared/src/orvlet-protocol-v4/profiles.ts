// Pure function for filtering delivery profiles.
// The first step of the edge-layer flush pipeline: filter → coalesce → dedupe.
// ("subscriber profile first, then filter, then coalesce"), so that a broken connection is restored.
//
// Invariant (covered by the golden test): profile-filtered events must eventually be
// finalized by a non-filterable event — after row.delta(inputText) is filtered and
// enters the document, row.upserted must carry the entire inputText, otherwise a
// replayable subscriber is permanently missing data.
// Two-profile end-to-end bit consistency test.
import type { DeliveryProfile } from "./core.js";
import type { ConversationDelta } from "./delta.js";
import type { ConversationRow } from "./rows.js";

export function filterConversationRowsForProfile(
  rows: readonly ConversationRow[],
  _profile: DeliveryProfile,
): ConversationRow[] {
  // HookInvocationRow has converged to a desktop/mobile shared client-safe summary; at present there is no
  // profile-specific full line, while still keeping pure-function boundaries for future control rows to use.
  return [...rows];
}

/**
 * Filter the delta sequence by the profile's streamPaths.
 * row.delta is filtered by flow capacity; the structural integrity line keeps the same product facts in both profiles.
 * Pure function, does not mutate its input; output preserves the authorized log order.
 */
export function filterConversationDeltasForProfile(
  deltas: readonly ConversationDelta[],
  profile: DeliveryProfile,
): ConversationDelta[] {
  return deltas.filter((delta) => {
    if (delta.op === "row.delta") return profile.streamPaths[delta.path];
    return true;
  });
}
