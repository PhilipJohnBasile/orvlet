// Maintained amortized O(1) index for long conversation threads (specs/runtime-and-ui-performance.md §3).
// Provides O(1) lookup by rowId, entityId, toolCallId, sourceCommandId, turnId, quote anchor,
// prompt jump target, and per-turn latest assistant text row without linear O(N) scans or Map copies.
import {
  getConversationRowWindowInteriorGeneration,
  type ConversationRow,
  type ToolCallRow,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { ThreadRenderUnitIndex } from "@/v4/threadRenderUnitIndex.js";
import {
  VersionedMapStore,
  VersionedSetStore,
  type VersionedMapView,
  type VersionedSetView,
} from "@/v4/versionedCollections.js";

export {
  getThreadRenderUnitIndex,
  resolvePromptJumpTargetFromIndex,
  type IndexedPromptQuery,
  type ThreadRenderUnitIndex,
} from "@/v4/threadRenderUnitIndex.js";

export interface ThreadRowIndex {
  readonly rows: readonly ConversationRow[];
  readonly rowIndexById: ReadonlyMap<number, number>;
  readonly rowIndexByEntityId: ReadonlyMap<string, number>;
  readonly rowIndexByToolCallId: ReadonlyMap<string, number>;
  readonly toolCallRowById: ReadonlyMap<string, ToolCallRow>;
  readonly rowIndexBySourceCommandId: ReadonlyMap<string, number>;
  readonly lastAssistantTextRowIdByTurn: ReadonlyMap<string, number>;
  readonly turnsWithSummaryReasoning: ReadonlySet<string>;
}

export interface ResolvedQuoteAnchor {
  readonly row: ConversationRow;
  readonly rowIndex: number;
  readonly unitIndex: number;
}

interface ThreadRowIndexLineage {
  version: number;
  readonly rowIndexById: VersionedMapStore<number, number>;
  readonly rowIndexByEntityId: VersionedMapStore<string, number>;
  readonly rowIndexByToolCallId: VersionedMapStore<string, number>;
  readonly toolCallRowById: VersionedMapStore<string, ToolCallRow>;
  readonly rowIndexBySourceCommandId: VersionedMapStore<string, number>;
  readonly lastAssistantTextRowIdByTurn: VersionedMapStore<string, number>;
  readonly turnsWithSummaryReasoning: VersionedSetStore<string>;
}

const threadRowIndexCache = new WeakMap<readonly ConversationRow[], ThreadRowIndex>();
const threadRowIndexByFirstRow = new WeakMap<ConversationRow, ThreadRowIndex[]>();
const lineageByRowIndex = new WeakMap<
  ThreadRowIndex,
  { lineage: ThreadRowIndexLineage; version: number }
>();

function indexSingleRow(row: ConversationRow, index: number, lineage: ThreadRowIndexLineage): void {
  lineage.rowIndexById.setAtTip(row.rowId, index);
  if (row.entityId) {
    lineage.rowIndexByEntityId.setAtTip(row.entityId, index);
  }
  switch (row.kind) {
    case "toolCall":
      lineage.rowIndexByToolCallId.setAtTip(row.toolCallId, index);
      lineage.toolCallRowById.setAtTip(row.toolCallId, row);
      break;
    case "userInput":
      if (row.sourceCommandId) {
        lineage.rowIndexBySourceCommandId.setAtTip(row.sourceCommandId, index);
      }
      break;
    case "turnHeader":
      if (row.sourceCommandId && !lineage.rowIndexBySourceCommandId.hasAtTip(row.sourceCommandId)) {
        lineage.rowIndexBySourceCommandId.setAtTip(row.sourceCommandId, index);
      }
      break;
    case "assistantText":
      lineage.lastAssistantTextRowIdByTurn.setAtTip(row.turnId, row.rowId);
      break;
    case "reasoning":
      if (row.format === "summary") {
        lineage.turnsWithSummaryReasoning.addAtTip(row.turnId);
      }
      break;
    default:
      break;
  }
}

function createRowIndexSnapshot(
  rows: readonly ConversationRow[],
  lineage: ThreadRowIndexLineage,
): ThreadRowIndex {
  const index: ThreadRowIndex = {
    rows,
    rowIndexById: lineage.rowIndexById.snapshot(),
    rowIndexByEntityId: lineage.rowIndexByEntityId.snapshot(),
    rowIndexByToolCallId: lineage.rowIndexByToolCallId.snapshot(),
    toolCallRowById: lineage.toolCallRowById.snapshot(),
    rowIndexBySourceCommandId: lineage.rowIndexBySourceCommandId.snapshot(),
    lastAssistantTextRowIdByTurn: lineage.lastAssistantTextRowIdByTurn.snapshot(),
    turnsWithSummaryReasoning: lineage.turnsWithSummaryReasoning.snapshot(),
  };
  lineageByRowIndex.set(index, { lineage, version: lineage.version });
  return index;
}

function recordRowIndex(rows: readonly ConversationRow[], index: ThreadRowIndex): void {
  threadRowIndexCache.set(rows, index);
  if (rows.length === 0) return;
  const firstRow = rows[0]!;
  const lineage = lineageByRowIndex.get(index)?.lineage;
  const existing = threadRowIndexByFirstRow.get(firstRow);
  if (!existing) {
    threadRowIndexByFirstRow.set(firstRow, [index]);
    return;
  }
  const sameLineageIdx = lineage
    ? existing.findIndex((candidate) => lineageByRowIndex.get(candidate)?.lineage === lineage)
    : -1;
  if (sameLineageIdx >= 0) {
    existing[sameLineageIdx] = index;
    return;
  }
  if (existing.length < 2) {
    existing.push(index);
  } else {
    existing[0] = existing[1]!;
    existing[1] = index;
  }
}

function buildFullThreadRowIndex(rows: readonly ConversationRow[]): ThreadRowIndex {
  const lineage: ThreadRowIndexLineage = {
    version: 1,
    rowIndexById: new VersionedMapStore<number, number>(),
    rowIndexByEntityId: new VersionedMapStore<string, number>(),
    rowIndexByToolCallId: new VersionedMapStore<string, number>(),
    toolCallRowById: new VersionedMapStore<string, ToolCallRow>(),
    rowIndexBySourceCommandId: new VersionedMapStore<string, number>(),
    lastAssistantTextRowIdByTurn: new VersionedMapStore<string, number>(),
    turnsWithSummaryReasoning: new VersionedSetStore<string>(),
  };
  for (let i = 0; i < rows.length; i += 1) {
    indexSingleRow(rows[i]!, i, lineage);
  }
  const index = createRowIndexSnapshot(rows, lineage);
  recordRowIndex(rows, index);
  return index;
}

function findBestCandidatePreviousRowIndex(
  rows: readonly ConversationRow[],
): ThreadRowIndex | null {
  if (rows.length === 0) return null;
  const candidates = threadRowIndexByFirstRow.get(rows[0]!);
  if (!candidates) return null;
  let best: ThreadRowIndex | null = null;
  for (const candidate of candidates) {
    if (
      canIncrementallyExtendRowIndex(candidate.rows, rows) &&
      (!best || candidate.rows.length > best.rows.length)
    ) {
      best = candidate;
    }
  }
  return best;
}

/**
 * Returns the cached amortized-O(1) ThreadRowIndex for `rows`. When `previous` (or a cached
 * same-thread predecessor) shares an identical prefix with `rows`, only the changed tail is
 * indexed into the persistent versioned lineage without rescanning or copying prior Maps/Sets.
 */
export function getThreadRowIndex(
  rows: readonly ConversationRow[],
  previous?: ThreadRowIndex | null,
): ThreadRowIndex {
  const cached = threadRowIndexCache.get(rows);
  if (cached) return cached;

  const predecessor =
    previous !== undefined && previous !== null
      ? canIncrementallyExtendRowIndex(previous.rows, rows)
        ? previous
        : null
      : findBestCandidatePreviousRowIndex(rows);

  if (predecessor) {
    const built = extendThreadRowIndex(predecessor, rows);
    if (built) {
      recordRowIndex(rows, built);
      return built;
    }
  }

  return buildFullThreadRowIndex(rows);
}

function sameTailIdentity(prevLast: ConversationRow, nextAtPrevLast: ConversationRow): boolean {
  if (prevLast === nextAtPrevLast) return true;
  if (
    prevLast.rowId !== nextAtPrevLast.rowId ||
    prevLast.kind !== nextAtPrevLast.kind ||
    prevLast.turnId !== nextAtPrevLast.turnId ||
    prevLast.entityId !== nextAtPrevLast.entityId
  ) {
    return false;
  }
  if (prevLast.kind === "toolCall" && nextAtPrevLast.kind === "toolCall") {
    return prevLast.toolCallId === nextAtPrevLast.toolCallId;
  }
  if (prevLast.kind === "userInput" && nextAtPrevLast.kind === "userInput") {
    return prevLast.sourceCommandId === nextAtPrevLast.sourceCommandId;
  }
  if (prevLast.kind === "turnHeader" && nextAtPrevLast.kind === "turnHeader") {
    return prevLast.sourceCommandId === nextAtPrevLast.sourceCommandId;
  }
  if (prevLast.kind === "reasoning" && nextAtPrevLast.kind === "reasoning") {
    return prevLast.format === nextAtPrevLast.format;
  }
  return true;
}

function canIncrementallyExtendRowIndex(
  prevRows: readonly ConversationRow[],
  nextRows: readonly ConversationRow[],
): boolean {
  if (prevRows.length === 0 || nextRows.length < prevRows.length) return false;
  const prevLen = prevRows.length;
  if (prevRows[0] !== nextRows[0]) return false;
  if (prevLen >= 3) {
    const mid = prevLen >> 1;
    if (prevRows[mid] !== nextRows[mid]) return false;
  }
  if (prevLen >= 2 && prevRows[prevLen - 2] !== nextRows[prevLen - 2]) return false;
  const nextGen = getConversationRowWindowInteriorGeneration(nextRows);
  if (nextGen !== 0 && nextGen !== getConversationRowWindowInteriorGeneration(prevRows)) {
    return false;
  }
  return sameTailIdentity(prevRows[prevLen - 1]!, nextRows[prevLen - 1]!);
}

function extendThreadRowIndex(
  previous: ThreadRowIndex,
  nextRows: readonly ConversationRow[],
): ThreadRowIndex | null {
  const prevLen = previous.rows.length;
  const prevLast = previous.rows[prevLen - 1]!;
  const nextAtPrevLast = nextRows[prevLen - 1]!;
  const isPureSameRowTailStreamingUpdate =
    nextRows.length === prevLen &&
    prevLast.rowId === nextAtPrevLast.rowId &&
    prevLast.entityId === nextAtPrevLast.entityId &&
    prevLast.turnId === nextAtPrevLast.turnId &&
    prevLast.kind === nextAtPrevLast.kind &&
    (prevLast.kind === "assistantText" ||
      (prevLast.kind === "reasoning" &&
        nextAtPrevLast.kind === "reasoning" &&
        prevLast.format === nextAtPrevLast.format));

  const lineageMeta = lineageByRowIndex.get(previous);
  if (isPureSameRowTailStreamingUpdate) {
    // Streaming text/reasoning delta on the last row does not alter any index map entry.
    const reused: ThreadRowIndex = {
      rows: nextRows,
      rowIndexById: previous.rowIndexById,
      rowIndexByEntityId: previous.rowIndexByEntityId,
      rowIndexByToolCallId: previous.rowIndexByToolCallId,
      toolCallRowById: previous.toolCallRowById,
      rowIndexBySourceCommandId: previous.rowIndexBySourceCommandId,
      lastAssistantTextRowIdByTurn: previous.lastAssistantTextRowIdByTurn,
      turnsWithSummaryReasoning: previous.turnsWithSummaryReasoning,
    };
    if (lineageMeta) {
      lineageByRowIndex.set(reused, lineageMeta);
    }
    return reused;
  }

  // Only advance in-place when `previous` is the unbranched tip of its lineage;
  // branching off an older snapshot falls back cleanly to a fresh lineage.
  if (!lineageMeta || lineageMeta.version !== lineageMeta.lineage.version) {
    return null;
  }

  const { lineage } = lineageMeta;
  lineage.version += 1;
  lineage.rowIndexById.beginNextVersion();
  lineage.rowIndexByEntityId.beginNextVersion();
  lineage.rowIndexByToolCallId.beginNextVersion();
  lineage.toolCallRowById.beginNextVersion();
  lineage.rowIndexBySourceCommandId.beginNextVersion();
  lineage.lastAssistantTextRowIdByTurn.beginNextVersion();
  lineage.turnsWithSummaryReasoning.beginNextVersion();

  const startIndex = prevLast === nextAtPrevLast ? prevLen : prevLen - 1;
  for (let i = startIndex; i < nextRows.length; i += 1) {
    indexSingleRow(nextRows[i]!, i, lineage);
  }

  return createRowIndexSnapshot(nextRows, lineage);
}

export function getRowById(index: ThreadRowIndex, rowId: number): ConversationRow | undefined {
  const position = index.rowIndexById.get(rowId);
  return position === undefined ? undefined : index.rows[position];
}

export function getRowByEntityId(
  index: ThreadRowIndex,
  entityId: string,
): ConversationRow | undefined {
  const position = index.rowIndexByEntityId.get(entityId);
  return position === undefined ? undefined : index.rows[position];
}

export function getToolCallRowById(
  index: ThreadRowIndex,
  toolCallId: string,
): ToolCallRow | undefined {
  return index.toolCallRowById.get(toolCallId);
}

export function isThreadRowIndexTip(index: ThreadRowIndex): boolean {
  const meta = lineageByRowIndex.get(index);
  return (
    meta !== undefined &&
    meta.version === meta.lineage.version &&
    (index.rowIndexById as VersionedMapView<number, number>).isTip() &&
    (index.turnsWithSummaryReasoning as VersionedSetView<string>).isTip()
  );
}

/** Returns the lineage revision number (1 on full build, +1 per incremental extend). */
export function getThreadRowIndexVersion(index: ThreadRowIndex): number {
  return lineageByRowIndex.get(index)?.version ?? 0;
}

/** O(1) quote/reply anchor lookup across row window and turn render units. */
export function resolveQuoteAnchor(
  rowIndex: ThreadRowIndex,
  unitIndex: ThreadRenderUnitIndex,
  rowId: number,
): ResolvedQuoteAnchor | null {
  const position = rowIndex.rowIndexById.get(rowId);
  if (position === undefined) return null;
  const row = rowIndex.rows[position];
  if (!row) return null;
  const targetUnitIndex =
    unitIndex.unitIndexByRowId.get(rowId) ?? unitIndex.unitIndexByTurnId.get(row.turnId) ?? -1;
  return { row, rowIndex: position, unitIndex: targetUnitIndex };
}
