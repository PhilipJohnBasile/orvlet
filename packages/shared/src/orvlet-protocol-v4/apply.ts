// Application of Delta vocabulary normalization (pure function).
// This is part of the protocol contract: coalesce's "sensory maintenance" is adjudicated by this function —
// applyAll(s, coalesce(ds)) must be bit-for-bit consistent with applyAll(s, ds) (golden test).
// The client store's apply logic is a hosted rewrite of this function and introduces no additional branches.
import type { ConversationDelta } from "./delta.js";
import type { ConversationSnapshot } from "./snapshot.js";
import type { ConversationRow } from "./rows.js";
import type { StreamablePath } from "./core.js";

/**
 * The servers are only available in the unpublished candidate list.
 *
 * Cold recovery re-applies from scratch every time; each repeated append/upsert grows the history
 * rows.window, and rowId is searched linearly again; long sessions therefore degrade to O(N²). The candidate is not yet visible
 * The same array and incremental index can be reused within this clear segregation boundary; the normal client still uses the above
 * unchanged semantics, avoiding published snapshots being altered by subsequent events.
 */
export interface MutableConversationSnapshotAccumulator {
  snapshot: ConversationSnapshot;
  rowIndexById: Map<number, number>;
}

export function createMutableConversationSnapshotAccumulator(
  snapshot: ConversationSnapshot,
): MutableConversationSnapshotAccumulator {
  const window = [...snapshot.rows.window];
  return {
    snapshot: {
      ...snapshot,
      rows: { ...snapshot.rows, window },
    },
    rowIndexById: new Map(window.map((row, index) => [row.rowId, index])),
  };
}

// row.delta is only allowed on the stream path (immutable, server-guaranteed).
// This function follows the protocol semantics: a route that does not exist / has no target is a no-op (a patch that does not match = no-op).
function appendToRow(
  row: ConversationRow,
  path: StreamablePath,
  append: string,
  tokenMetrics?: Extract<ConversationDelta, { op: "row.delta" }>["tokenMetrics"],
): ConversationRow {
  switch (path) {
    case "text":
      if (row.kind === "assistantText") {
        return { ...row, text: row.text + append, ...(tokenMetrics ? { tokenMetrics } : {}) };
      }
      if (row.kind === "reasoning") {
        return { ...row, text: row.text + append };
      }
      return row;
    case "inputText":
      if (row.kind === "toolCall") {
        return { ...row, inputText: row.inputText + append };
      }
      return row;
    case "output.text":
      if (row.kind === "toolCall" && row.output) {
        return {
          ...row,
          output: { ...row.output, text: row.output.text + append },
        };
      }
      return row;
    case "summaryText":
      if (row.kind === "subagent") {
        return { ...row, summaryText: row.summaryText + append };
      }
      return row;
  }
}

// Immutable rowId -> array index cache per published rows.window array so single-delta and
// batch-delta applications locate rows in O(1) instead of linearly scanning long threads
// (specs/runtime-and-ui-performance.md §3). Cached maps are never mutated after insertion.
const immutableRowIndexCache = new WeakMap<readonly ConversationRow[], ReadonlyMap<number, number>>();
// Tracks interior-row mutations/truncations via an integer generation so UI thread indexes
// can verify in O(1) without retaining prior windows that an immutable prefix was untouched.
const rowWindowInteriorGenCache = new WeakMap<readonly ConversationRow[], number>();
let nextInteriorMutationGen = 1;

export function getConversationRowWindowInteriorGeneration(
  window: readonly ConversationRow[],
): number {
  return rowWindowInteriorGenCache.get(window) ?? 0;
}

function getImmutableRowIndex(window: readonly ConversationRow[]): ReadonlyMap<number, number> {
  const cached = immutableRowIndexCache.get(window);
  if (cached) return cached;
  const map = new Map<number, number>();
  for (let i = 0; i < window.length; i += 1) {
    map.set(window[i]!.rowId, i);
  }
  immutableRowIndexCache.set(window, map);
  return map;
}

function findRowIndexFast(window: readonly ConversationRow[], rowId: number): number {
  const lastIndex = window.length - 1;
  if (lastIndex < 0) return -1;
  if (window[lastIndex]!.rowId === rowId) return lastIndex;
  const index = getImmutableRowIndex(window).get(rowId);
  return index === undefined ? -1 : index;
}

/** Applies a single delta, returning the new image (not modified). */
export function applyConversationDelta(
  snapshot: ConversationSnapshot,
  delta: ConversationDelta,
): ConversationSnapshot {
  switch (delta.op) {
    case "row.appended": {
      const window = [...snapshot.rows.window, delta.row];
      const prevGen = getConversationRowWindowInteriorGeneration(snapshot.rows.window);
      if (prevGen !== 0) rowWindowInteriorGenCache.set(window, prevGen);
      return {
        ...snapshot,
        rows: {
          ...snapshot.rows,
          window,
          totalCount: snapshot.rows.totalCount + 1,
          firstRowId: snapshot.rows.firstRowId ?? delta.row.rowId,
        },
      };
    }
    case "row.upserted": {
      const index = findRowIndexFast(snapshot.rows.window, delta.row.rowId);
      // a rowId that does not match = no-op (removal can only be done via rows/range).
      if (index === -1) return snapshot;
      const window = [...snapshot.rows.window];
      window[index] = delta.row;
      const cachedIndex = immutableRowIndexCache.get(snapshot.rows.window);
      if (cachedIndex) immutableRowIndexCache.set(window, cachedIndex);
      const nextGen =
        index < snapshot.rows.window.length - 1
          ? nextInteriorMutationGen++
          : getConversationRowWindowInteriorGeneration(snapshot.rows.window);
      if (nextGen !== 0) rowWindowInteriorGenCache.set(window, nextGen);
      return { ...snapshot, rows: { ...snapshot.rows, window } };
    }
    case "row.removed": {
      const window = snapshot.rows.window.filter((row) => row.rowId < delta.fromRowId);
      const removed = snapshot.rows.window.length - window.length;
      const removesEntireActiveBranch =
        snapshot.rows.firstRowId !== null && delta.fromRowId <= snapshot.rows.firstRowId;
      rowWindowInteriorGenCache.set(window, nextInteriorMutationGen++);
      return {
        ...snapshot,
        rows: {
          ...snapshot.rows,
          window,
          // After rewind, firstRowId continues to increase; if the old firstRowId is kept, the UI will set
          // The old branch keeps rowId; the empty hole is defined as "fill earlier". The full volume and end window must be on the first line
          // Starting from the active-branch cut number, the next append creates a new first line.
          totalCount: removesEntireActiveBranch
            ? 0
            : Math.max(0, snapshot.rows.totalCount - removed),
          firstRowId: removesEntireActiveBranch ? null : snapshot.rows.firstRowId,
        },
      };
    }
    case "row.delta": {
      const index = findRowIndexFast(snapshot.rows.window, delta.rowId);
      const target = snapshot.rows.window[index];
      if (index === -1 || target === undefined) return snapshot;
      const window = [...snapshot.rows.window];
      window[index] = appendToRow(target, delta.path, delta.append, delta.tokenMetrics);
      const cachedIndex = immutableRowIndexCache.get(snapshot.rows.window);
      if (cachedIndex) immutableRowIndexCache.set(window, cachedIndex);
      const nextGen =
        index < snapshot.rows.window.length - 1
          ? nextInteriorMutationGen++
          : getConversationRowWindowInteriorGeneration(snapshot.rows.window);
      if (nextGen !== 0) rowWindowInteriorGenCache.set(window, nextGen);
      return { ...snapshot, rows: { ...snapshot.rows, window } };
    }
    case "state.updated":
      // Full key replacement: the patch key overwrite takes precedence; never deeply merged.
      return { ...snapshot, ...delta.patch };
  }
}

/** Apply a series delta with O(1) row lookups and at most one window clone per batch. */
export function applyConversationDeltas(
  snapshot: ConversationSnapshot,
  deltas: readonly ConversationDelta[],
): ConversationSnapshot {
  if (deltas.length === 0) return snapshot;
  if (deltas.length === 1) return applyConversationDelta(snapshot, deltas[0]!);

  let nextSnapshot: ConversationSnapshot = snapshot;
  const batchState: {
    window: ConversationRow[] | null;
    rowIndexMap: Map<number, number> | null;
  } = {
    window: null,
    rowIndexMap: null,
  };
  let totalCount = snapshot.rows.totalCount;
  let firstRowId = snapshot.rows.firstRowId;
  let rowsChanged = false;
  const originalLastIndex = snapshot.rows.window.length - 1;
  let touchedInterior = false;

  const ensureMutableWindow = (): ConversationRow[] => {
    if (!batchState.window) {
      batchState.window = [...snapshot.rows.window];
    }
    return batchState.window;
  };

  const findIndexInBatch = (rowId: number): number => {
    const window = batchState.window ?? snapshot.rows.window;
    const lastIndex = window.length - 1;
    if (lastIndex < 0) return -1;
    if (window[lastIndex]!.rowId === rowId) return lastIndex;
    if (!batchState.rowIndexMap) {
      batchState.rowIndexMap = batchState.window
        ? new Map(batchState.window.map((row, idx) => [row.rowId, idx]))
        : new Map(getImmutableRowIndex(snapshot.rows.window));
    }
    const index = batchState.rowIndexMap.get(rowId);
    return index === undefined ? -1 : index;
  };

  for (const delta of deltas) {
    switch (delta.op) {
      case "row.appended": {
        const window = ensureMutableWindow();
        const nextIndex = window.length;
        window.push(delta.row);
        batchState.rowIndexMap?.set(delta.row.rowId, nextIndex);
        totalCount += 1;
        firstRowId ??= delta.row.rowId;
        rowsChanged = true;
        break;
      }
      case "row.upserted": {
        const index = findIndexInBatch(delta.row.rowId);
        if (index === -1) break;
        const window = ensureMutableWindow();
        window[index] = delta.row;
        if (index < originalLastIndex) touchedInterior = true;
        rowsChanged = true;
        break;
      }
      case "row.removed": {
        const window = ensureMutableWindow();
        const removesEntireActiveBranch =
          firstRowId !== null && delta.fromRowId <= firstRowId;
        let writeIndex = 0;
        for (let i = 0; i < window.length; i += 1) {
          const row = window[i]!;
          if (row.rowId >= delta.fromRowId) continue;
          window[writeIndex] = row;
          writeIndex += 1;
        }
        const removed = window.length - writeIndex;
        window.length = writeIndex;
        totalCount = removesEntireActiveBranch ? 0 : Math.max(0, totalCount - removed);
        firstRowId = removesEntireActiveBranch ? null : firstRowId;
        batchState.rowIndexMap = null;
        touchedInterior = true;
        rowsChanged = true;
        break;
      }
      case "row.delta": {
        const index = findIndexInBatch(delta.rowId);
        const sourceWindow = batchState.window ?? snapshot.rows.window;
        const target = sourceWindow[index];
        if (index === -1 || target === undefined) break;
        const window = ensureMutableWindow();
        window[index] = appendToRow(target, delta.path, delta.append, delta.tokenMetrics);
        if (index < originalLastIndex) touchedInterior = true;
        rowsChanged = true;
        break;
      }
      case "state.updated":
        nextSnapshot =
          nextSnapshot === snapshot
            ? { ...snapshot, ...delta.patch }
            : Object.assign(nextSnapshot, delta.patch);
        break;
    }
  }

  if (!rowsChanged || !batchState.window) {
    return nextSnapshot;
  }
  if (batchState.rowIndexMap) {
    immutableRowIndexCache.set(batchState.window, batchState.rowIndexMap);
  }
  const nextGen = touchedInterior
    ? nextInteriorMutationGen++
    : getConversationRowWindowInteriorGeneration(snapshot.rows.window);
  if (nextGen !== 0) {
    rowWindowInteriorGenCache.set(batchState.window, nextGen);
  }
  const nextRows = {
    ...snapshot.rows,
    window: batchState.window,
    totalCount,
    firstRowId,
  };
  return nextSnapshot === snapshot
    ? { ...snapshot, rows: nextRows }
    : { ...nextSnapshot, rows: nextRows };
}

/**
 * Applies a delta to the unpublished candidate state; must be `applyConversationDelta` of consensus.
 * Callers must not keep calling this function after exposing `accumulator.snapshot` to subscribers.
 */
export function applyConversationDeltaMutable(
  accumulator: MutableConversationSnapshotAccumulator,
  delta: ConversationDelta,
): void {
  const snapshot = accumulator.snapshot;
  switch (delta.op) {
    case "row.appended":
      accumulator.rowIndexById.set(delta.row.rowId, snapshot.rows.window.length);
      snapshot.rows.window.push(delta.row);
      snapshot.rows.totalCount += 1;
      snapshot.rows.firstRowId ??= delta.row.rowId;
      return;
    case "row.upserted": {
      const index = accumulator.rowIndexById.get(delta.row.rowId);
      if (index === undefined) return;
      snapshot.rows.window[index] = delta.row;
      return;
    }
    case "row.removed": {
      const removesEntireActiveBranch =
        snapshot.rows.firstRowId !== null && delta.fromRowId <= snapshot.rows.firstRowId;
      let writeIndex = 0;
      for (const row of snapshot.rows.window) {
        if (row.rowId >= delta.fromRowId) continue;
        snapshot.rows.window[writeIndex] = row;
        writeIndex += 1;
      }
      const removed = snapshot.rows.window.length - writeIndex;
      snapshot.rows.window.length = writeIndex;
      snapshot.rows.totalCount = removesEntireActiveBranch
        ? 0
        : Math.max(0, snapshot.rows.totalCount - removed);
      snapshot.rows.firstRowId = removesEntireActiveBranch ? null : snapshot.rows.firstRowId;
      accumulator.rowIndexById.clear();
      snapshot.rows.window.forEach((row, index) => accumulator.rowIndexById.set(row.rowId, index));
      return;
    }
    case "row.delta": {
      const index = accumulator.rowIndexById.get(delta.rowId);
      if (index === undefined) return;
      const target = snapshot.rows.window[index];
      if (target === undefined) return;
      snapshot.rows.window[index] = appendToRow(target, delta.path, delta.append, delta.tokenMetrics);
      return;
    }
    case "state.updated":
      // Same as the immutable update rule: patching by field key replaces the whole value, with no deep merge.
      Object.assign(snapshot, delta.patch);
  }
}

/** Applies an ordered set of deltas; only valid for unpublished candidate snapshots. */
export function applyConversationDeltasMutable(
  accumulator: MutableConversationSnapshotAccumulator,
  deltas: readonly ConversationDelta[],
): void {
  for (const delta of deltas) applyConversationDeltaMutable(accumulator, delta);
}
