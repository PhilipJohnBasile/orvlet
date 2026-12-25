import type { ConversationRow, SessionPhase } from "@orvlet/shared/orvlet-protocol-v4";
import {
  resolveConversationRowsPartition,
  type ConversationRowsPartition,
} from "@/v4/conversationProjectionStore.js";
import {
  groupDraftUnits,
  materializeDraftUnit,
  normalizeRenderUnitPosition,
  resolveTurnRunning,
  shouldKeepRenderUnit,
  type BuildConversationTurnRenderUnitsOptions,
  type ConversationTurnRenderUnit,
  type DraftTurnRenderUnit,
} from "@/v4/conversationTurnRenderUnits.js";

/** Zero-allocation element-wise reference equality check for immutable row and render-unit arrays. */
export function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/** Zero-allocation shallow own-property comparator using `Object.is`, optionally skipping one key. */
export function sameFields(
  a: object | undefined,
  b: object | undefined,
  ignoredKey?: string,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  let fieldCount = 0;
  for (const key in left) {
    if (key === ignoredKey) continue;
    if (!Object.hasOwn(right, key) || !Object.is(left[key], right[key])) return false;
    fieldCount += 1;
  }
  for (const key in right) {
    if (key !== ignoredKey) fieldCount -= 1;
  }
  return fieldCount === 0;
}

/** Partitioned render units matching `ConversationRowsPartition` (`specs/streaming-window-step.md`, row 3315). */
export interface ConversationTurnRenderUnitsPartition {
  /** Historical turn units; keeps array reference across tail-only streaming frames. */
  readonly history: readonly ConversationTurnRenderUnit[];
  /** Active tail turn units (typically 0-1 items). */
  readonly tail: readonly ConversationTurnRenderUnit[];
}

/**
 * Partitioned render-unit selector whose concatenated output matches `buildConversationTurnRenderUnits`,
 * while keeping historical turn derivation O(1) on tail-only streaming frames.
 *
 * History units are cached by `partition.history` reference. Extra cache dependencies are enabled
 * lazily only when history contains headerless turns (phase-dependent), running turns (clock-dependent),
 * or plugin-pinned tool rows (`pluginUiPinResolver`).
 */
export function createConversationTurnRenderUnitsSelector() {
  type Entry = {
    draft: DraftTurnRenderUnit;
    isLast: boolean;
    phase: SessionPhase | undefined;
    clock: number | undefined;
    pinnedRows: ConversationRow[];
    unit: ConversationTurnRenderUnit;
  };
  type HistoryCache = {
    rows: readonly ConversationRow[];
    draftCount: number;
    phaseDependent: boolean;
    phase: SessionPhase | undefined;
    clockDependent: boolean;
    clock: number | undefined;
    pinDependent: boolean;
    resolver: BuildConversationTurnRenderUnitsOptions["pluginUiPinResolver"];
    units: ConversationTurnRenderUnit[];
    /** Cached history array when all tail drafts were filtered out so the last historical turn becomes last. */
    tailDropped?: {
      phase: SessionPhase | undefined;
      units: readonly ConversationTurnRenderUnit[];
    };
  };

  let historyEntries = new Map<string, Entry>();
  let tailEntries = new Map<string, Entry>();
  let history: HistoryCache | null = null;
  let previousTailUnits: ConversationTurnRenderUnit[] = [];

  const materializeReusing = (
    draft: DraftTurnRenderUnit,
    index: number,
    total: number,
    options: BuildConversationTurnRenderUnitsOptions,
    lookup: (key: string) => Entry | undefined,
    next: Map<string, Entry>,
  ): Entry => {
    const old = lookup(draft.key);
    const isLast = index === total - 1;
    const phase = draft.header ? undefined : options.sessionPhase;
    const clock = resolveTurnRunning(draft, options) ? options.nowMs : undefined;
    const resolver = options.pluginUiPinResolver;
    const pinnedRows = resolver ? draft.orderedRows.filter((row) => resolver(row)) : [];
    const unchanged =
      old !== undefined &&
      old.draft.header === draft.header &&
      sameItems(old.draft.orderedRows, draft.orderedRows) &&
      old.isLast === isLast &&
      old.phase === phase &&
      old.clock === clock &&
      sameItems(old.pinnedRows, pinnedRows);
    const entry: Entry = {
      draft,
      isLast,
      phase,
      clock,
      pinnedRows,
      unit: unchanged ? old.unit : materializeDraftUnit(draft, index, total, options),
    };
    next.set(draft.key, entry);
    return entry;
  };

  const isHistoryReusable = (
    cache: HistoryCache | null,
    rows: readonly ConversationRow[],
    options: BuildConversationTurnRenderUnitsOptions,
  ): cache is HistoryCache =>
    cache !== null &&
    cache.rows === rows &&
    (!cache.phaseDependent || cache.phase === options.sessionPhase) &&
    (!cache.clockDependent || cache.clock === options.nowMs) &&
    (!cache.pinDependent || cache.resolver === options.pluginUiPinResolver);

  return (
    partition: ConversationRowsPartition,
    options: BuildConversationTurnRenderUnitsOptions = {},
  ): ConversationTurnRenderUnitsPartition => {
    const previousHistoryEntries = historyEntries;
    const previousTailEntries = tailEntries;
    const tailDrafts = groupDraftUnits(partition.tail);

    if (!isHistoryReusable(history, partition.history, options)) {
      const drafts = groupDraftUnits(partition.history);
      const total = drafts.length + tailDrafts.length;
      const next = new Map<string, Entry>();
      let clockDependent = false;
      const materialized = drafts.map((draft, index) => {
        const entry = materializeReusing(
          draft,
          index,
          total,
          options,
          (key) => previousHistoryEntries.get(key) ?? previousTailEntries.get(key),
          next,
        );
        if (entry.clock !== undefined) clockDependent = true;
        return entry.unit;
      });
      historyEntries = next;
      const kept = materialized.filter(shouldKeepRenderUnit);
      const units = kept.map((unit, index) =>
        normalizeRenderUnitPosition(unit, index, kept.length + 1, options),
      );
      const resolver = options.pluginUiPinResolver;
      history = {
        rows: partition.history,
        draftCount: drafts.length,
        phaseDependent: drafts.some((draft) => !draft.header),
        phase: options.sessionPhase,
        clockDependent,
        clock: options.nowMs,
        pinDependent:
          resolver !== undefined &&
          drafts.some((draft) => draft.orderedRows.some((row) => resolver(row))),
        resolver,
        units,
      };
    }

    const historyDraftCount = history.draftCount;
    const tailNext = new Map<string, Entry>();
    const tailKept = tailDrafts
      .map(
        (draft, index) =>
          materializeReusing(
            draft,
            historyDraftCount + index,
            historyDraftCount + tailDrafts.length,
            options,
            (key) => previousTailEntries.get(key) ?? previousHistoryEntries.get(key),
            tailNext,
          ).unit,
      )
      .filter(shouldKeepRenderUnit);
    tailEntries = tailNext;
    const historyCount = history.units.length;
    const nextTailUnits = tailKept.map((unit, index) =>
      normalizeRenderUnitPosition(unit, historyCount + index, historyCount + tailKept.length, options),
    );
    const tailUnits = sameItems(nextTailUnits, previousTailUnits) ? previousTailUnits : nextTailUnits;
    previousTailUnits = tailUnits;

    let historyUnits: readonly ConversationTurnRenderUnit[] = history.units;
    const lastIndex = historyCount - 1;
    if (tailUnits.length === 0 && lastIndex >= 0) {
      if (!history.tailDropped || history.tailDropped.phase !== options.sessionPhase) {
        const last = normalizeRenderUnitPosition(
          history.units[lastIndex]!,
          lastIndex,
          historyCount,
          options,
        );
        history.tailDropped = {
          phase: options.sessionPhase,
          units:
            last === history.units[lastIndex]
              ? history.units
              : [...history.units.slice(0, -1), last],
        };
      }
      historyUnits = history.tailDropped.units;
    }

    return { history: historyUnits, tail: tailUnits };
  };
}

/** Partitioned render units plus their flat concatenation for consumers that index all units. */
export interface ConversationTurnRenderUnitsResult extends ConversationTurnRenderUnitsPartition {
  /** `[...history, ...tail]`; keeps its reference while neither half changes. */
  readonly units: ConversationTurnRenderUnit[];
}

/**
 * Builder used by `ConversationTimeline`: resolves the rows partition (O(1) when the projection store
 * advanced it for this delta frame) and returns partitioned units, so `ConversationTurnNavigator`
 * receives `{ history, tail }` and history units are reused by reference without scanning history rows.
 */
export function createConversationTurnRenderUnitsPartitionBuilder(): (
  rows: readonly ConversationRow[],
  options?: BuildConversationTurnRenderUnitsOptions,
) => ConversationTurnRenderUnitsResult {
  const selectPartition = createConversationTurnRenderUnitsSelector();
  let previousRows: readonly ConversationRow[] | null = null;
  let previousPartition: ConversationRowsPartition | null = null;
  let previousResult: ConversationTurnRenderUnitsResult | null = null;

  return (rows, options = {}) => {
    const rowsPartition =
      rows === previousRows && previousPartition
        ? previousPartition
        : resolveConversationRowsPartition(rows, previousPartition);
    previousRows = rows;
    previousPartition = rowsPartition;

    const unitPartition = selectPartition(rowsPartition, options);
    if (
      previousResult !== null &&
      previousResult.history === unitPartition.history &&
      previousResult.tail === unitPartition.tail
    ) {
      return previousResult;
    }
    previousResult = {
      history: unitPartition.history,
      tail: unitPartition.tail,
      units: [...unitPartition.history, ...unitPartition.tail],
    };
    return previousResult;
  };
}

/**
 * Reuses finished turn objects while the running turn changes, so memoized rows do not rerender
 * on every clock tick or streaming delta. Flat-array view of the partitioned builder.
 */
export function createConversationTurnRenderUnitsBuilder(): (
  rows: readonly ConversationRow[],
  options?: BuildConversationTurnRenderUnitsOptions,
) => ConversationTurnRenderUnit[] {
  const build = createConversationTurnRenderUnitsPartitionBuilder();
  return (rows, options = {}) => build(rows, options).units;
}
