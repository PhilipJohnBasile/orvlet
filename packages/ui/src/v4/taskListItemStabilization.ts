// Task list row reference stabilization (shared through the lane).
//
// sessions-index / Controller tasks-index: each content will be fully rebuilt as OrvletTaskMeta[],
// Even when the content is completely unchanged (e.g. only the unconsumed list changed), the activity download describes the "new group reference" as new data:
// Grouped view of the whole tree refreshes, virtual weight measurement, workspace cache stored/invalidated — manifested as
// "The right output tool, the result is the left-side list, the whole recharges." Here is a line-by-line reference to stabilization: equal content reuses old objects;
// The entire table is equal to the old array, allowing the array to depend on the same element identity for memo and effect. All the shortcuts.
import type { OrvletTaskMeta } from "@orvlet/shared";

export function buildTaskListItemIdentityKey(meta: OrvletTaskMeta): string {
  return `${meta.workspaceIdentity?.trim() || meta.workspacePath}::${meta.taskId}`;
}

/**
 * Structural Equality: Ignoring key Enter the order, take it `undefined` The absence of the state (and JSON The sequence is consistent).
 *
 * Not intended here `JSON.stringify` Comparison: Upward Controller / tasks-index join A large number of conditions of use
 * (`...(x ? { k: v } : {})`)Construct object, different from content key The order on the string is not consistent, stabilization will be
 * The silence degrades to "every new quote" — "the whole list flashes
 * down" silently back, and no errors, no logs, no indicators.
 * The field-by-field comparison allows the equal value to judge not depending on the structural order of this hidden assumption, followed by the short path in the first difference.
 */
export function areStabilizedValuesEquivalent(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((value, index) => areStabilizedValuesEquivalent(value, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
  const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  return leftKeys.every((key) => areStabilizedValuesEquivalent(leftRecord[key], rightRecord[key]));
}

/** Field equal value (inbound field structure comparison; task meta It is a small object, the cost can be ignored). */
export function areTaskListItemsEquivalent(left: OrvletTaskMeta, right: OrvletTaskMeta): boolean {
  return areStabilizedValuesEquivalent(left, right);
}

/** Reference stabilization: the equal value item replicates the old object; the whole old number group replicates when the order and content are equal. */
export function stabilizeTaskListItems<T extends OrvletTaskMeta>(previous: T[], next: T[]): T[] {
  if (previous.length === 0) {
    return next;
  }
  const previousByKey = new Map(
    previous.map((meta) => [buildTaskListItemIdentityKey(meta), meta] as const),
  );
  let identical = previous.length === next.length;
  const stabilized = next.map((meta, index) => {
    const previousMeta = previousByKey.get(buildTaskListItemIdentityKey(meta));
    if (previousMeta && areTaskListItemsEquivalent(previousMeta, meta)) {
      if (identical && previous[index] !== previousMeta) {
        identical = false;
      }
      return previousMeta;
    }
    identical = false;
    return meta;
  });
  return identical ? previous : stabilized;
}
