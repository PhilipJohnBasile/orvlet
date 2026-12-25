// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure resizable track-sizing math for CSV/TSV and XLSX spreadsheet grids
// (specs/forge-files-worktree-dx.md). Uses O(K) sorted overrides so 10,000-row sheets stay instant.
import { csvColumnName } from "@orvlet/shared";

export const SPREADSHEET_DEFAULT_COL_WIDTH = 140;
export const SPREADSHEET_MIN_COL_WIDTH = 48;
export const SPREADSHEET_MAX_COL_WIDTH = 640;

export const SPREADSHEET_DEFAULT_ROW_HEIGHT = 28;
export const SPREADSHEET_MIN_ROW_HEIGHT = 22;
export const SPREADSHEET_MAX_ROW_HEIGHT = 240;

export const SPREADSHEET_COL_KEY_STEP = 16;
export const SPREADSHEET_ROW_KEY_STEP = 8;

const AUTO_FIT_MAX_SAMPLE_ROWS = 400;
const AUTO_FIT_CHAR_WIDTH_PX = 7.5;
const AUTO_FIT_HORIZONTAL_PADDING_PX = 24;
const AUTO_FIT_LINE_HEIGHT_PX = 18;
const AUTO_FIT_VERTICAL_PADDING_PX = 10;

export type TrackAxis = "column" | "row";

export interface TrackMetrics {
  readonly count: number;
  readonly defaultSize: number;
  readonly totalSize: number;
  sizeOf(index: number): number;
  offsetOf(index: number): number;
  indexAtOffset(offset: number): number;
  visibleRange(scrollOffset: number, viewportSize: number, overscan: number): { first: number; last: number };
}

export function clampTrackSize(axis: TrackAxis, value: number): number {
  const min = axis === "column" ? SPREADSHEET_MIN_COL_WIDTH : SPREADSHEET_MIN_ROW_HEIGHT;
  const max = axis === "column" ? SPREADSHEET_MAX_COL_WIDTH : SPREADSHEET_MAX_ROW_HEIGHT;
  const fallback = axis === "column" ? SPREADSHEET_DEFAULT_COL_WIDTH : SPREADSHEET_DEFAULT_ROW_HEIGHT;
  if (!Number.isFinite(value)) return fallback;
  return Math.round(Math.min(max, Math.max(min, value)));
}

export function resizeTrackOverride(
  overrides: Readonly<Record<number, number>>,
  index: number,
  nextSize: number,
  axis: TrackAxis,
): Record<number, number> {
  if (!Number.isInteger(index) || index < 0) return { ...overrides };
  const clamped = clampTrackSize(axis, nextSize);
  const defaultSize = axis === "column" ? SPREADSHEET_DEFAULT_COL_WIDTH : SPREADSHEET_DEFAULT_ROW_HEIGHT;
  const next = { ...overrides };
  if (clamped === defaultSize) delete next[index];
  else next[index] = clamped;
  return next;
}

export function resetTrackOverride(
  overrides: Readonly<Record<number, number>>,
  index: number,
): Record<number, number> {
  if (!(index in overrides)) return { ...overrides };
  const next = { ...overrides };
  delete next[index];
  return next;
}

/**
 * Builds O(1) / O(K) offset and window lookup for `count` tracks with sparse overrides.
 */
export function createTrackMetrics(
  count: number,
  defaultSize: number,
  overrides: Readonly<Record<number, number>>,
): TrackMetrics {
  const safeCount = Math.max(0, count);
  const entries = Object.entries(overrides)
    .map(([key, size]) => ({ index: Number.parseInt(key, 10), size }))
    .filter((entry) => Number.isInteger(entry.index) && entry.index >= 0 && entry.index < safeCount && Number.isFinite(entry.size))
    .sort((a, b) => a.index - b.index);

  const sizeMap = new Map<number, number>(entries.map((entry) => [entry.index, entry.size]));
  const cumulativeDelta: number[] = [];
  let runningDelta = 0;
  for (const entry of entries) {
    runningDelta += entry.size - defaultSize;
    cumulativeDelta.push(runningDelta);
  }

  const sizeOf = (index: number): number => sizeMap.get(index) ?? defaultSize;

  const deltaBefore = (index: number): number => {
    if (entries.length === 0 || index <= entries[0]!.index) return 0;
    let lo = 0;
    let hi = entries.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (entries[mid]!.index < index) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best >= 0 ? cumulativeDelta[best]! : 0;
  };

  const offsetOf = (index: number): number => {
    const clamped = Math.max(0, Math.min(safeCount, index));
    return clamped * defaultSize + deltaBefore(clamped);
  };

  const totalSize = safeCount * defaultSize + runningDelta;

  const indexAtOffset = (offset: number): number => {
    if (safeCount <= 1 || offset <= 0) return 0;
    if (offset >= totalSize) return safeCount - 1;
    if (entries.length === 0) return Math.min(safeCount - 1, Math.floor(offset / defaultSize));
    let lo = 0;
    let hi = safeCount - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const start = offsetOf(mid);
      const end = start + sizeOf(mid);
      if (offset < start) hi = mid - 1;
      else if (offset >= end) lo = mid + 1;
      else return mid;
    }
    return Math.max(0, Math.min(safeCount - 1, lo));
  };

  const visibleRange = (scrollOffset: number, viewportSize: number, overscan: number) => {
    if (safeCount === 0) return { first: 0, last: -1 };
    const startIdx = indexAtOffset(Math.max(0, scrollOffset));
    const endIdx = indexAtOffset(Math.max(0, scrollOffset + Math.max(1, viewportSize)));
    return {
      first: Math.max(0, startIdx - overscan),
      last: Math.min(safeCount - 1, endIdx + overscan),
    };
  };

  return { count: safeCount, defaultSize, totalSize, sizeOf, offsetOf, indexAtOffset, visibleRange };
}

/** Computes a bounded auto-fit column width from populated cells in `column`. */
export function autoFitColumnWidth(
  cells: Readonly<Record<string, string>>,
  column: number,
  rowCount: number,
): number {
  const colLetters = csvColumnName(column);
  let longest = colLetters.length;
  const limit = Math.min(rowCount, AUTO_FIT_MAX_SAMPLE_ROWS);
  for (let row = 0; row < limit; row += 1) {
    const value = cells[`${colLetters}${row + 1}`];
    if (!value) continue;
    for (const line of value.split(/\r?\n/u)) {
      if (line.length > longest) longest = line.length;
    }
  }
  return clampTrackSize("column", longest * AUTO_FIT_CHAR_WIDTH_PX + AUTO_FIT_HORIZONTAL_PADDING_PX);
}

/** Computes a bounded auto-fit row height from populated cells in `row` and their current column widths. */
export function autoFitRowHeight(
  cells: Readonly<Record<string, string>>,
  row: number,
  columnCount: number,
  columnWidthOf: (column: number) => number,
): number {
  let maxLines = 1;
  for (let column = 0; column < columnCount; column += 1) {
    const value = cells[`${csvColumnName(column)}${row + 1}`];
    if (!value) continue;
    const usableChars = Math.max(6, Math.floor((columnWidthOf(column) - AUTO_FIT_HORIZONTAL_PADDING_PX) / AUTO_FIT_CHAR_WIDTH_PX));
    let lines = 0;
    for (const segment of value.split(/\r?\n/u)) {
      lines += Math.max(1, Math.ceil(segment.length / usableChars));
    }
    if (lines > maxLines) maxLines = lines;
  }
  return clampTrackSize("row", maxLines * AUTO_FIT_LINE_HEIGHT_PX + AUTO_FIT_VERTICAL_PADDING_PX);
}
