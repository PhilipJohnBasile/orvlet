// The value index as the runtime sees it (specs/agent-memory.md, "Idle-time consolidation by
// measured value"). Core may not import adapters, so the Host passes a factory for the deletable
// SQLite cache; this module holds only the port, the rows and the expiry candidate rule. Pure.
import type { MemoryRecord } from "./record.js";
import type { MemoryUsage } from "./ranking.js";
import { EXPIRE_VALUE_BELOW, memoryValue } from "./value.js";

export const MEMORY_VALUE_INDEX_FILE_NAME = ".memory-value-index.sqlite";

export interface MemoryValueRow {
  name: string;
  layer: string;
  salience: number;
  recallCount: number;
  updatedAtMs: number;
  value: number;
}

export interface MemoryValueIndex {
  /** Replaces every row from the Markdown source of truth. */
  rebuild(rows: readonly MemoryValueRow[]): void;
  /** Lowest value first, ties by name. */
  lowestValue(limit: number): MemoryValueRow[];
  close(): void;
}

export type MemoryValueIndexFactory = (path: string) => MemoryValueIndex;

export function memoryValueRows(
  records: readonly MemoryRecord[],
  usage: Readonly<Record<string, MemoryUsage>>,
  nowMs: number,
): MemoryValueRow[] {
  return records.map((record) => ({
    name: record.name,
    layer: record.layer,
    salience: record.salience,
    recallCount: usage[record.name]?.recallCount ?? 0,
    updatedAtMs: record.updatedAtMs,
    value: memoryValue(record, usage[record.name], nowMs),
  }));
}

/**
 * The notes the index says may be forgotten: semantic, never recalled and below the value floor.
 * `isExpirable` still checks idle age, author and protections, so the index can only narrow this
 * candidate set, never expire a protected note.
 */
export function expiryCandidateNames(rows: readonly MemoryValueRow[]): Set<string> {
  return new Set(
    rows
      .filter((row) => row.layer === "semantic" && row.recallCount === 0 && row.value < EXPIRE_VALUE_BELOW)
      .map((row) => row.name),
  );
}

/** Rebuilds the cache from the Markdown rows and returns the ranked expiry candidates. */
export function valueIndexCandidates(
  records: readonly MemoryRecord[],
  usage: Readonly<Record<string, MemoryUsage>>,
  nowMs: number,
  index: MemoryValueIndex,
): Set<string> {
  index.rebuild(memoryValueRows(records, usage, nowMs));
  return expiryCandidateNames(index.lowestValue(records.length));
}
