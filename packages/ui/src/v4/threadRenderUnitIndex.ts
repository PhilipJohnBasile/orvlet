// Maintained amortized O(1) render-unit index for long conversation threads (specs/runtime-and-ui-performance.md §3).
// Provides O(1) lookup by rowId, turnId, and prompt query jump targets while reusing prefix turns on streaming deltas.
import type { UserInputRow } from "@orvlet/shared/orvlet-protocol-v4";
import type { ConversationTurnRenderUnit } from "@/v4/conversationTurnRenderUnits.js";
import { VersionedMapStore, VersionedSetStore } from "@/v4/versionedCollections.js";

export interface IndexedPromptQuery {
  readonly row: UserInputRow;
  readonly rowId: number;
  readonly unitIndex: number;
  readonly queryIndex: number;
}

export interface ThreadRenderUnitIndex {
  readonly units: readonly ConversationTurnRenderUnit[];
  readonly unitIndexByRowId: ReadonlyMap<number, number>;
  readonly unitIndexByTurnId: ReadonlyMap<string, number>;
  readonly promptQueries: readonly IndexedPromptQuery[];
  readonly promptQueryRowIds: ReadonlySet<number>;
  readonly promptQueryIndexByRowId: ReadonlyMap<number, number>;
}

interface ThreadRenderUnitIndexLineage {
  version: number;
  readonly unitIndexByRowId: VersionedMapStore<number, number>;
  readonly unitIndexByTurnId: VersionedMapStore<string, number>;
  readonly promptQueryRowIds: VersionedSetStore<number>;
  readonly promptQueryIndexByRowId: VersionedMapStore<number, number>;
  promptQueries: IndexedPromptQuery[];
}

const threadRenderUnitIndexCache = new WeakMap<
  readonly ConversationTurnRenderUnit[],
  ThreadRenderUnitIndex
>();
const threadRenderUnitIndexByFirstUnit = new WeakMap<
  ConversationTurnRenderUnit,
  ThreadRenderUnitIndex[]
>();
const lineageByUnitIndex = new WeakMap<
  ThreadRenderUnitIndex,
  { lineage: ThreadRenderUnitIndexLineage; version: number }
>();

function indexUnitRowsIntoLineage(
  unit: ConversationTurnRenderUnit,
  unitIndex: number,
  lineage: ThreadRenderUnitIndexLineage,
  rowStart = 0,
): void {
  lineage.unitIndexByTurnId.setAtTip(unit.turnId, unitIndex);
  if (unit.header) {
    lineage.unitIndexByRowId.setAtTip(unit.header.rowId, unitIndex);
  }
  for (let i = rowStart; i < unit.renderRows.length; i += 1) {
    lineage.unitIndexByRowId.setAtTip(unit.renderRows[i]!.rowId, unitIndex);
  }
  if (rowStart === 0) {
    for (const row of unit.visibleUserInputs) {
      lineage.unitIndexByRowId.setAtTip(row.rowId, unitIndex);
      if (row.origin === "realUser") {
        const queryIndex = lineage.promptQueries.length;
        lineage.promptQueries.push({ row, rowId: row.rowId, unitIndex, queryIndex });
        lineage.promptQueryRowIds.addAtTip(row.rowId);
        lineage.promptQueryIndexByRowId.setAtTip(row.rowId, queryIndex);
      }
    }
    for (const row of unit.hookInvocations) {
      lineage.unitIndexByRowId.setAtTip(row.rowId, unitIndex);
    }
  }
}

function createUnitIndexSnapshot(
  units: readonly ConversationTurnRenderUnit[],
  lineage: ThreadRenderUnitIndexLineage,
  promptQueries: readonly IndexedPromptQuery[],
): ThreadRenderUnitIndex {
  const index: ThreadRenderUnitIndex = {
    units,
    unitIndexByRowId: lineage.unitIndexByRowId.snapshot(),
    unitIndexByTurnId: lineage.unitIndexByTurnId.snapshot(),
    promptQueries,
    promptQueryRowIds: lineage.promptQueryRowIds.snapshot(),
    promptQueryIndexByRowId: lineage.promptQueryIndexByRowId.snapshot(),
  };
  lineageByUnitIndex.set(index, { lineage, version: lineage.version });
  return index;
}

function recordUnitIndex(
  units: readonly ConversationTurnRenderUnit[],
  index: ThreadRenderUnitIndex,
): void {
  threadRenderUnitIndexCache.set(units, index);
  if (units.length === 0) return;
  const firstUnit = units[0]!;
  const lineage = lineageByUnitIndex.get(index)?.lineage;
  const existing = threadRenderUnitIndexByFirstUnit.get(firstUnit);
  if (!existing) {
    threadRenderUnitIndexByFirstUnit.set(firstUnit, [index]);
    return;
  }
  const sameLineageIdx = lineage
    ? existing.findIndex((candidate) => lineageByUnitIndex.get(candidate)?.lineage === lineage)
    : -1;
  if (sameLineageIdx >= 0) {
    existing[sameLineageIdx] = index;
    return;
  }
  if (existing.length < 2) existing.push(index);
  else {
    existing[0] = existing[1]!;
    existing[1] = index;
  }
}

function canIncrementallyExtendUnitIndex(
  prevUnits: readonly ConversationTurnRenderUnit[],
  nextUnits: readonly ConversationTurnRenderUnit[],
): boolean {
  if (prevUnits.length === 0 || nextUnits.length < prevUnits.length) return false;
  const prevLen = prevUnits.length;
  if (prevUnits[0] !== nextUnits[0]) return false;
  if (prevLen >= 3 && prevUnits[prevLen >> 1] !== nextUnits[prevLen >> 1]) return false;
  if (prevLen >= 2 && prevUnits[prevLen - 2] !== nextUnits[prevLen - 2]) return false;
  const prevLast = prevUnits[prevLen - 1]!;
  const nextAtPrevLast = nextUnits[prevLen - 1]!;
  if (prevLast === nextAtPrevLast) return true;
  if (nextUnits.length !== prevLen || prevLast.turnId !== nextAtPrevLast.turnId) return false;
  if ((prevLast.header?.rowId ?? null) !== (nextAtPrevLast.header?.rowId ?? null)) return false;
  if (
    prevLast.visibleUserInputs.length !== nextAtPrevLast.visibleUserInputs.length ||
    prevLast.hookInvocations.length !== nextAtPrevLast.hookInvocations.length
  ) {
    return false;
  }
  if (nextAtPrevLast.renderRows.length < prevLast.renderRows.length) return false;
  if (
    prevLast.renderRows.length > 0 &&
    prevLast.renderRows[0]!.rowId !== nextAtPrevLast.renderRows[0]!.rowId
  ) {
    return false;
  }
  if (
    prevLast.renderRows.length === nextAtPrevLast.renderRows.length &&
    prevLast.renderRows.length > 0 &&
    prevLast.renderRows.at(-1)!.rowId !== nextAtPrevLast.renderRows.at(-1)!.rowId
  ) {
    return false;
  }
  return true;
}

function buildFullThreadRenderUnitIndex(
  units: readonly ConversationTurnRenderUnit[],
): ThreadRenderUnitIndex {
  const lineage: ThreadRenderUnitIndexLineage = {
    version: 1,
    unitIndexByRowId: new VersionedMapStore<number, number>(),
    unitIndexByTurnId: new VersionedMapStore<string, number>(),
    promptQueryRowIds: new VersionedSetStore<number>(),
    promptQueryIndexByRowId: new VersionedMapStore<number, number>(),
    promptQueries: [],
  };
  for (let unitIndex = 0; unitIndex < units.length; unitIndex += 1) {
    indexUnitRowsIntoLineage(units[unitIndex]!, unitIndex, lineage);
  }
  const index = createUnitIndexSnapshot(units, lineage, lineage.promptQueries);
  recordUnitIndex(units, index);
  return index;
}

/**
 * Returns the cached O(1) render-unit index for `units` (rowId -> unitIndex, turnId -> unitIndex,
 * prompt query ids and O(1) query jump table), reusing prefix units on streaming tail updates.
 */
export function getThreadRenderUnitIndex(
  units: readonly ConversationTurnRenderUnit[],
  previous?: ThreadRenderUnitIndex | null,
): ThreadRenderUnitIndex {
  const cached = threadRenderUnitIndexCache.get(units);
  if (cached) return cached;

  const candidates =
    previous !== undefined && previous !== null
      ? [previous]
      : units.length > 0
        ? (threadRenderUnitIndexByFirstUnit.get(units[0]!) ?? [])
        : [];
  const predecessor = candidates.find((candidate) =>
    canIncrementallyExtendUnitIndex(candidate.units, units),
  );
  if (predecessor) {
    const lineageMeta = lineageByUnitIndex.get(predecessor);
    const prevLen = predecessor.units.length;
    const prevLast = predecessor.units[prevLen - 1]!;
    const nextAtPrevLast = units[prevLen - 1]!;
    const pureSameTailRowIds =
      units.length === prevLen &&
      prevLast.renderRows.length === nextAtPrevLast.renderRows.length &&
      (prevLast === nextAtPrevLast ||
        prevLast.renderRows.at(-1)?.rowId === nextAtPrevLast.renderRows.at(-1)?.rowId);

    if (pureSameTailRowIds) {
      const reused: ThreadRenderUnitIndex = {
        units,
        unitIndexByRowId: predecessor.unitIndexByRowId,
        unitIndexByTurnId: predecessor.unitIndexByTurnId,
        promptQueries: predecessor.promptQueries,
        promptQueryRowIds: predecessor.promptQueryRowIds,
        promptQueryIndexByRowId: predecessor.promptQueryIndexByRowId,
      };
      if (lineageMeta) lineageByUnitIndex.set(reused, lineageMeta);
      recordUnitIndex(units, reused);
      return reused;
    }

    if (lineageMeta && lineageMeta.version === lineageMeta.lineage.version) {
      const { lineage } = lineageMeta;
      const prevPromptCount = lineage.promptQueries.length;
      lineage.version += 1;
      lineage.unitIndexByRowId.beginNextVersion();
      lineage.unitIndexByTurnId.beginNextVersion();
      lineage.promptQueryRowIds.beginNextVersion();
      lineage.promptQueryIndexByRowId.beginNextVersion();
      lineage.promptQueries = [...lineage.promptQueries];

      if (prevLast !== nextAtPrevLast) {
        const tailIdx = prevLen - 1;
        const rowStart = prevLast.renderRows.length;
        for (let i = rowStart; i < nextAtPrevLast.renderRows.length; i += 1) {
          lineage.unitIndexByRowId.setAtTip(nextAtPrevLast.renderRows[i]!.rowId, tailIdx);
        }
      }
      for (let unitIndex = prevLen; unitIndex < units.length; unitIndex += 1) {
        indexUnitRowsIntoLineage(units[unitIndex]!, unitIndex, lineage);
      }
      const nextPromptQueries =
        lineage.promptQueries.length === prevPromptCount
          ? predecessor.promptQueries
          : lineage.promptQueries;
      lineage.promptQueries = nextPromptQueries as IndexedPromptQuery[];
      const extended = createUnitIndexSnapshot(units, lineage, nextPromptQueries);
      recordUnitIndex(units, extended);
      return extended;
    }
  }

  return buildFullThreadRenderUnitIndex(units);
}

/** O(1) previous/next prompt jump resolution using the maintained prompt query index. */
export function resolvePromptJumpTargetFromIndex(
  unitIndex: ThreadRenderUnitIndex,
  direction: "prev" | "next",
  currentRowId: number | null,
): number | null {
  const { promptQueries, promptQueryIndexByRowId } = unitIndex;
  if (promptQueries.length === 0) return null;
  const currentIdx = currentRowId !== null ? (promptQueryIndexByRowId.get(currentRowId) ?? -1) : -1;
  if (direction === "prev") {
    if (currentIdx === -1) return promptQueries[promptQueries.length - 1]!.rowId;
    if (currentIdx === 0) return null;
    return promptQueries[currentIdx - 1]!.rowId;
  }
  if (currentIdx === -1) return promptQueries[0]!.rowId;
  if (currentIdx >= promptQueries.length - 1) return null;
  return promptQueries[currentIdx + 1]!.rowId;
}
