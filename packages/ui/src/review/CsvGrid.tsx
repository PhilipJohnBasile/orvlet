// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Virtualized, resizable table for a CSV or TSV file in element feedback (specs/csv-table-viewer.md,
// specs/forge-files-worktree-dx.md): only visible rows and columns are in the DOM, column-letter
// headers and the first row stay pinned, cells/rectangles can be commented on, and columns/rows
// support pointer-drag resizing, double-click auto-fit, and keyboard resize/reset.
import { useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { buildCellRangeTarget, csvColumnName, csvRectangleLabel, type ElementTarget } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { SpreadsheetResizeHandle } from "./SpreadsheetResizeHandle.js";
import {
  SPREADSHEET_DEFAULT_COL_WIDTH,
  SPREADSHEET_DEFAULT_ROW_HEIGHT,
  autoFitColumnWidth,
  autoFitRowHeight,
  createTrackMetrics,
  resetTrackOverride,
  resizeTrackOverride,
  type TrackMetrics,
} from "./spreadsheetTrackSizing.js";

export const CSV_GRID_ROW_HEIGHT = SPREADSHEET_DEFAULT_ROW_HEIGHT;
export const CSV_GRID_COLUMN_WIDTH = SPREADSHEET_DEFAULT_COL_WIDTH;
export const CSV_GRID_GUTTER_WIDTH = 56;
const VIEWPORT_HEIGHT = 380;
const OVERSCAN = 6;
const COLUMN_OVERSCAN = 2;

interface Position {
  row: number;
  column: number;
}

export function csvGridWindow(
  scrollTop: number,
  scrollLeft: number,
  viewportWidth: number,
  viewportHeight: number,
  rows: number,
  columns: number,
  rowMetrics?: TrackMetrics,
  columnMetrics?: TrackMetrics,
): { firstRow: number; lastRow: number; firstColumn: number; lastColumn: number } {
  const rowRange = rowMetrics
    ? rowMetrics.visibleRange(scrollTop, viewportHeight, OVERSCAN)
    : {
        first: Math.max(0, Math.floor(scrollTop / CSV_GRID_ROW_HEIGHT) - OVERSCAN),
        last: Math.min(rows - 1, Math.ceil((scrollTop + viewportHeight) / CSV_GRID_ROW_HEIGHT) + OVERSCAN),
      };
  const colRange = columnMetrics
    ? columnMetrics.visibleRange(scrollLeft, viewportWidth, COLUMN_OVERSCAN)
    : {
        first: Math.max(0, Math.floor(scrollLeft / CSV_GRID_COLUMN_WIDTH) - COLUMN_OVERSCAN),
        last: Math.min(columns - 1, Math.ceil((scrollLeft + viewportWidth) / CSV_GRID_COLUMN_WIDTH) + COLUMN_OVERSCAN),
      };
  return {
    firstRow: rowRange.first,
    lastRow: rowRange.last,
    firstColumn: colRange.first,
    lastColumn: colRange.last,
  };
}

export function CsvGrid({
  sheet,
  commented,
  onChoose,
}: {
  sheet: { name: string; cells: Record<string, string>; truncated?: true };
  /** `Sheet!A1` keys (top-left cells) that already have a comment. */
  commented: ReadonlySet<string>;
  onChoose: (build: () => ElementTarget) => void;
}) {
  const bounds = useMemo(() => {
    let rows = 1;
    let columns = 1;
    for (const reference of Object.keys(sheet.cells)) {
      const letters = /^[A-Z]+/u.exec(reference)?.[0] ?? "A";
      let column = 0;
      for (const letter of letters) column = column * 26 + (letter.charCodeAt(0) - 64);
      rows = Math.max(rows, Number.parseInt(reference.slice(letters.length), 10) || 1);
      columns = Math.max(columns, column);
    }
    return { rows, columns };
  }, [sheet.cells]);

  const [scroll, setScroll] = useState({ top: 0, left: 0 });
  const [anchor, setAnchor] = useState<Position | null>(null);
  const [focus, setFocus] = useState<Position | null>(null);
  const [columnWidths, setColumnWidths] = useState<Record<number, number>>({});
  const [rowHeights, setRowHeights] = useState<Record<number, number>>({});
  const dragging = useRef(false);
  const viewport = useRef<HTMLDivElement | null>(null);

  const colMetrics = useMemo(
    () => createTrackMetrics(bounds.columns, CSV_GRID_COLUMN_WIDTH, columnWidths),
    [bounds.columns, columnWidths],
  );
  const rowMetrics = useMemo(
    () => createTrackMetrics(bounds.rows, CSV_GRID_ROW_HEIGHT, rowHeights),
    [bounds.rows, rowHeights],
  );
  const hasCustomSizes = Object.keys(columnWidths).length > 0 || Object.keys(rowHeights).length > 0;

  const width = viewport.current?.clientWidth || 900;
  const view = csvGridWindow(scroll.top, scroll.left, width, VIEWPORT_HEIGHT, bounds.rows, bounds.columns, rowMetrics, colMetrics);
  const reference = (position: Position) => `${csvColumnName(position.column)}${position.row + 1}`;
  const selection =
    anchor && focus
      ? { top: Math.min(anchor.row, focus.row), bottom: Math.max(anchor.row, focus.row), left: Math.min(anchor.column, focus.column), right: Math.max(anchor.column, focus.column) }
      : null;
  const selectionLabel = selection ? csvRectangleLabel(selection.top, selection.left, selection.bottom, selection.right) : null;
  const inSelection = (row: number, column: number) =>
    Boolean(selection && row >= selection.top && row <= selection.bottom && column >= selection.left && column <= selection.right);

  const headerRowHeight = rowMetrics.sizeOf(0);
  const pinnedTotalHeight = CSV_GRID_ROW_HEIGHT + headerRowHeight;

  const move = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const delta: Record<string, Position> = {
      ArrowUp: { row: -1, column: 0 },
      ArrowDown: { row: 1, column: 0 },
      ArrowLeft: { row: 0, column: -1 },
      ArrowRight: { row: 0, column: 1 },
    };
    const step = delta[event.key];
    if (!step) return;
    event.preventDefault();
    const from = focus ?? { row: 0, column: 0 };
    const next = {
      row: Math.min(bounds.rows - 1, Math.max(0, from.row + step.row)),
      column: Math.min(bounds.columns - 1, Math.max(0, from.column + step.column)),
    };
    setFocus(next);
    if (!event.shiftKey || !anchor) setAnchor(next);
    const element = viewport.current;
    if (element) {
      const top = rowMetrics.offsetOf(next.row);
      const height = rowMetrics.sizeOf(next.row);
      if (top < element.scrollTop + pinnedTotalHeight) element.scrollTop = Math.max(0, top - pinnedTotalHeight);
      else if (top + height > element.scrollTop + VIEWPORT_HEIGHT) element.scrollTop = top + height - VIEWPORT_HEIGHT;
    }
  };

  const cell = (row: number, column: number, pinnedTop?: number) => {
    const key = `${csvColumnName(column)}${row + 1}`;
    const value = sheet.cells[key] ?? "";
    return (
      <div
        key={`${row}:${column}`}
        role="gridcell"
        aria-colindex={column + 1}
        aria-rowindex={row + 2}
        aria-selected={inSelection(row, column)}
        aria-label={`${sheet.name}!${key}${value ? `: ${value}` : " (empty)"}`}
        data-testid="csv-grid-cell"
        data-cell={`${sheet.name}!${key}`}
        className={`absolute overflow-hidden text-ellipsis whitespace-nowrap border-b border-r border-border px-2 py-1 text-ui-sm ${
          inSelection(row, column) ? "bg-menu-hover" : commented.has(`${sheet.name}!${key}`) ? "bg-surface-hover font-medium" : "bg-background"
        } ${pinnedTop !== undefined ? "z-10 font-medium" : ""}`}
        style={{
          left: CSV_GRID_GUTTER_WIDTH + colMetrics.offsetOf(column),
          top: pinnedTop ?? CSV_GRID_ROW_HEIGHT + rowMetrics.offsetOf(row),
          width: colMetrics.sizeOf(column),
          height: rowMetrics.sizeOf(row),
        }}
        onPointerDown={(event) => {
          const position = { row, column };
          dragging.current = true;
          if (event.shiftKey && anchor) setFocus(position);
          else {
            setAnchor(position);
            setFocus(position);
          }
        }}
        onPointerEnter={(event) => {
          if (dragging.current && event.buttons === 1) setFocus({ row, column });
        }}
        onPointerUp={() => {
          dragging.current = false;
        }}
      >
        {value}
      </div>
    );
  };

  const rowIndexes: number[] = [];
  for (let row = Math.max(1, view.firstRow); row <= view.lastRow; row += 1) rowIndexes.push(row);
  const columnIndexes: number[] = [];
  for (let column = view.firstColumn; column <= view.lastColumn; column += 1) columnIndexes.push(column);
  const totalHeight = CSV_GRID_ROW_HEIGHT + rowMetrics.totalSize;
  const totalWidth = CSV_GRID_GUTTER_WIDTH + colMetrics.totalSize;

  return (
    <section className="space-y-2" aria-label={`Table ${sheet.name}`} data-testid="csv-grid">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="csv-grid-comment-selection"
          disabled={!selection}
          onClick={() => {
            if (anchor && focus) onChoose(() => buildCellRangeTarget(sheet, reference(anchor), reference(focus)));
          }}
        >
          {selectionLabel ? `Comment on ${selectionLabel}` : "Comment on selection"}
        </Button>
        {hasCustomSizes ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="csv-grid-reset-sizes"
            onClick={() => {
              setColumnWidths({});
              setRowHeights({});
            }}
          >
            Reset sizes
          </Button>
        ) : null}
        <span className="text-ui-sm text-foreground-subtle" data-testid="csv-grid-summary">
          {`${bounds.rows} rows × ${bounds.columns} columns${sheet.truncated ? " (file truncated)" : ""}. Drag, or Shift+arrows, to select a rectangle.`}
        </span>
      </div>
      <div
        ref={viewport}
        role="grid"
        tabIndex={0}
        aria-label={`${sheet.name}, ${bounds.rows} rows`}
        aria-rowcount={bounds.rows + 1}
        aria-colcount={bounds.columns}
        data-testid="csv-grid-viewport"
        className="relative overflow-auto rounded-lg border border-border outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
        style={{ height: VIEWPORT_HEIGHT }}
        onScroll={(event) => setScroll({ top: event.currentTarget.scrollTop, left: event.currentTarget.scrollLeft })}
        onKeyDown={move}
        onPointerUp={() => {
          dragging.current = false;
        }}
      >
        <div style={{ position: "relative", height: totalHeight, width: totalWidth }}>
          <div className="sticky top-0 z-20" style={{ height: 0 }}>
            <div
              className="absolute border-b border-r border-border bg-surface-hover"
              style={{ left: 0, top: 0, width: CSV_GRID_GUTTER_WIDTH, height: CSV_GRID_ROW_HEIGHT }}
            />
            <div
              className="absolute select-none border-b border-r border-border bg-surface-hover px-2 py-1 text-right font-mono text-ui-sm text-foreground-subtle"
              style={{ left: 0, top: CSV_GRID_ROW_HEIGHT, width: CSV_GRID_GUTTER_WIDTH, height: headerRowHeight }}
            >
              1
              <SpreadsheetResizeHandle
                axis="row"
                label="Resize row 1"
                size={headerRowHeight}
                testId="csv-row-resize-0"
                onResize={(next) => setRowHeights((cur) => resizeTrackOverride(cur, 0, next, "row"))}
                onAutoFit={() =>
                  setRowHeights((cur) =>
                    resizeTrackOverride(cur, 0, autoFitRowHeight(sheet.cells, 0, bounds.columns, colMetrics.sizeOf), "row"),
                  )
                }
                onReset={() => setRowHeights((cur) => resetTrackOverride(cur, 0))}
              />
            </div>
            {columnIndexes.map((column) => {
              const colWidth = colMetrics.sizeOf(column);
              const colName = csvColumnName(column);
              return (
                <div
                  key={`h${column}`}
                  role="columnheader"
                  data-testid={`csv-col-header-${column}`}
                  className="absolute select-none border-b border-r border-border bg-surface-hover px-2 py-1 text-center font-mono text-ui-sm text-foreground-subtle"
                  style={{ left: CSV_GRID_GUTTER_WIDTH + colMetrics.offsetOf(column), top: 0, width: colWidth, height: CSV_GRID_ROW_HEIGHT }}
                >
                  {colName}
                  <SpreadsheetResizeHandle
                    axis="column"
                    label={`Resize column ${colName}`}
                    size={colWidth}
                    testId={`csv-col-resize-${column}`}
                    onResize={(next) => setColumnWidths((cur) => resizeTrackOverride(cur, column, next, "column"))}
                    onAutoFit={() =>
                      setColumnWidths((cur) =>
                        resizeTrackOverride(cur, column, autoFitColumnWidth(sheet.cells, column, bounds.rows), "column"),
                      )
                    }
                    onReset={() => setColumnWidths((cur) => resetTrackOverride(cur, column))}
                  />
                </div>
              );
            })}
            {columnIndexes.map((column) => cell(0, column, CSV_GRID_ROW_HEIGHT))}
          </div>
          {rowIndexes.map((row) => {
            const rowHeight = rowMetrics.sizeOf(row);
            return (
              <div key={`g${row}`}>
                <div
                  data-testid={`csv-row-gutter-${row}`}
                  className="absolute select-none border-b border-r border-border bg-surface-hover px-2 py-1 text-right font-mono text-ui-sm text-foreground-subtle"
                  style={{ left: 0, top: CSV_GRID_ROW_HEIGHT + rowMetrics.offsetOf(row), width: CSV_GRID_GUTTER_WIDTH, height: rowHeight }}
                >
                  {row + 1}
                  <SpreadsheetResizeHandle
                    axis="row"
                    label={`Resize row ${row + 1}`}
                    size={rowHeight}
                    testId={`csv-row-resize-${row}`}
                    onResize={(next) => setRowHeights((cur) => resizeTrackOverride(cur, row, next, "row"))}
                    onAutoFit={() =>
                      setRowHeights((cur) =>
                        resizeTrackOverride(cur, row, autoFitRowHeight(sheet.cells, row, bounds.columns, colMetrics.sizeOf), "row"),
                      )
                    }
                    onReset={() => setRowHeights((cur) => resetTrackOverride(cur, row))}
                  />
                </div>
                {columnIndexes.map((column) => cell(row, column))}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
