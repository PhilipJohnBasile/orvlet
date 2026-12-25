// Coalesce pure function: the same rule is shared with the CLI flush buffer and the gold test.
// The protocol requires: coalesce(deltas) is equivalent to submission — "the same event run with two profiles ends consistently."
// The gold test is an established condition; no combination can change the final condition of apply.
//
// Rules (closed set)
//   1. Adjacent row.delta with the same (rowId, path) → append;
//   2. Adjacent state.updated → patch key merge (whole-key replacement, safe);
//   3. row.delta followed by row.upserted with the same rowId → the former is discarded (whole-line replacement contains all additions);
//   4. row.removed is a barrier that no rule may cross;
//   5. Truncation is not handled by this function (it belongs to the channel layer).
import type { ConversationDelta } from "./delta.js";

function isBarrier(delta: ConversationDelta): boolean {
  return delta.op === "row.removed";
}

/**
 * Merges the delta sequence within one flush window while preserving semantics.
 * Input and output are both in authorized log order; pure function, input not modified.
 */
export function coalesceConversationDeltas(
  deltas: readonly ConversationDelta[],
): ConversationDelta[] {
  const result: ConversationDelta[] = [];

  for (const delta of deltas) {
    // Rule 3: row.upserted with the same rowId earlier than row.delta.
    // Only backtrack to the latest barrier (rule 4), not past the first upserted/appended for the rowId —
    // It passes through the "precedent generation line" add-on, changing the end.
    if (delta.op === "row.upserted") {
      for (let i = result.length - 1; i >= 0; i--) {
        const prev = result[i];
        if (prev === undefined || isBarrier(prev)) break;
        if (prev.op === "row.delta" && prev.rowId === delta.row.rowId) {
          result.splice(i, 1);
          continue;
        }
        if (
          (prev.op === "row.upserted" || prev.op === "row.appended") &&
          prev.row.rowId === delta.row.rowId
        ) {
          break;
        }
      }
    }

    const last = result[result.length - 1];

    // Rule 1: Join on the neighboring (rowId, path) of row.delta.
    if (
      delta.op === "row.delta" &&
      last?.op === "row.delta" &&
      last.rowId === delta.rowId &&
      last.path === delta.path
    ) {
      result[result.length - 1] = {
        op: "row.delta",
        rowId: delta.rowId,
        path: delta.path,
        append: last.append + delta.append,
        ...(delta.tokenMetrics ?? last.tokenMetrics
          ? { tokenMetrics: delta.tokenMetrics ?? last.tokenMetrics }
          : {}),
      };
      continue;
    }

    // Rule 2: In the neighboring state.updated, the later key overwrites the earlier one; a whole replacement within the key is safe.
    if (delta.op === "state.updated" && last?.op === "state.updated") {
      result[result.length - 1] = {
        op: "state.updated",
        patch: { ...last.patch, ...delta.patch },
      };
      continue;
    }

    // Neighboring with rowId of row.upserted: Leave the last item (the transmission of the entire replacement).
    if (
      delta.op === "row.upserted" &&
      last?.op === "row.upserted" &&
      last.row.rowId === delta.row.rowId
    ) {
      result[result.length - 1] = delta;
      continue;
    }

    result.push(delta);
  }

  return result;
}

/**
 * Coalescing supported by (sessions-index and similar latest-topic cases): keyed by key, keep only the last update of each object.
 * Guarantee: the retained item appears in the relative order of its "last appearance".
 */
export function conflateByKey<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  const lastIndexByKey = new Map<string, number>();
  items.forEach((item, index) => {
    lastIndexByKey.set(keyOf(item), index);
  });
  return items.filter((item, index) => lastIndexByKey.get(keyOf(item)) === index);
}
