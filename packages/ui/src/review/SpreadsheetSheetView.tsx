// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Resizable multi-sheet XLSX grid for element feedback (specs/forge-files-worktree-dx.md).
// Shares bounded column/row sizing, double-click auto-fit, and keyboard reset with CsvGrid.
import { useState } from "react";
import { buildCellTarget, csvColumnName, type ElementSnapshot, type ElementTarget } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import type { ElementComment } from "@/lib/elementFeedback.js";
import { SpreadsheetResizeHandle } from "./SpreadsheetResizeHandle.js";
import {
  SPREADSHEET_DEFAULT_COL_WIDTH,
  SPREADSHEET_DEFAULT_ROW_HEIGHT,
  autoFitColumnWidth,
  autoFitRowHeight,
  resetTrackOverride,
  resizeTrackOverride,
} from "./spreadsheetTrackSizing.js";

const MAX_GRID_ROWS = 200;
const MAX_GRID_COLUMNS = 30;

function gridBounds(cells: Record<string, string>): { rows: number; columns: number } {
  let rows = 1;
  let columns = 1;
  for (const reference of Object.keys(cells)) {
    const letters = /^[A-Z]+/u.exec(reference)?.[0] ?? "A";
    let column = 0;
    for (const letter of letters) column = column * 26 + (letter.charCodeAt(0) - 64);
    rows = Math.max(rows, Number.parseInt(reference.slice(letters.length), 10) || 1);
    columns = Math.max(columns, column);
  }
  return { rows: Math.min(rows, MAX_GRID_ROWS), columns: Math.min(columns, MAX_GRID_COLUMNS) };
}

function ResizableSheetTable({
  sheet,
  commented,
  onChoose,
}: {
  sheet: NonNullable<ElementSnapshot["sheets"]>[number];
  commented: ReadonlySet<string>;
  onChoose: (build: () => ElementTarget) => void;
}) {
  const bounds = gridBounds(sheet.cells);
  const [columnWidths, setColumnWidths] = useState<Record<number, number>>({});
  const [rowHeights, setRowHeights] = useState<Record<number, number>>({});
  const hasCustomSizes = Object.keys(columnWidths).length > 0 || Object.keys(rowHeights).length > 0;
  const colWidthOf = (column: number) => columnWidths[column] ?? SPREADSHEET_DEFAULT_COL_WIDTH;
  const rowHeightOf = (row: number) => rowHeights[row] ?? SPREADSHEET_DEFAULT_ROW_HEIGHT;

  return (
    <section className="space-y-1" aria-label={`Sheet ${sheet.name}`} data-testid="element-feedback-sheet">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-ui-sm font-medium text-foreground">{`Sheet: ${sheet.name}`}</h3>
        {hasCustomSizes ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="sheet-reset-sizes"
            onClick={() => {
              setColumnWidths({});
              setRowHeights({});
            }}
          >
            Reset sizes
          </Button>
        ) : null}
      </div>
      <div className="overflow-auto rounded-lg border border-border">
        <table className="table-fixed border-collapse text-ui-sm">
          <thead>
            <tr>
              <th className="w-12 bg-surface-hover px-1" />
              {Array.from({ length: bounds.columns }, (_, column) => {
                const colWidth = colWidthOf(column);
                const colLabel = csvColumnName(column);
                return (
                  <th
                    key={column}
                    style={{ width: colWidth }}
                    className="relative select-none bg-surface-hover px-2 font-mono font-normal text-foreground-subtle"
                  >
                    {colLabel}
                    <SpreadsheetResizeHandle
                      axis="column"
                      label={`Resize column ${colLabel}`}
                      size={colWidth}
                      testId={`sheet-col-resize-${column}`}
                      onResize={(next) => setColumnWidths((cur) => resizeTrackOverride(cur, column, next, "column"))}
                      onAutoFit={() =>
                        setColumnWidths((cur) =>
                          resizeTrackOverride(cur, column, autoFitColumnWidth(sheet.cells, column, bounds.rows), "column"),
                        )
                      }
                      onReset={() => setColumnWidths((cur) => resetTrackOverride(cur, column))}
                    />
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: bounds.rows }, (_, row) => {
              const rowHeight = rowHeightOf(row);
              return (
                <tr key={row} style={{ height: rowHeight }}>
                  <th className="relative select-none bg-surface-hover px-2 font-mono font-normal text-foreground-subtle">
                    {row + 1}
                    <SpreadsheetResizeHandle
                      axis="row"
                      label={`Resize row ${row + 1}`}
                      size={rowHeight}
                      testId={`sheet-row-resize-${row}`}
                      onResize={(next) => setRowHeights((cur) => resizeTrackOverride(cur, row, next, "row"))}
                      onAutoFit={() =>
                        setRowHeights((cur) =>
                          resizeTrackOverride(cur, row, autoFitRowHeight(sheet.cells, row, bounds.columns, colWidthOf), "row"),
                        )
                      }
                      onReset={() => setRowHeights((cur) => resetTrackOverride(cur, row))}
                    />
                  </th>
                  {Array.from({ length: bounds.columns }, (_, column) => {
                    const reference = `${csvColumnName(column)}${row + 1}`;
                    const value = sheet.cells[reference] ?? "";
                    const key = `${sheet.name}!${reference}`;
                    return (
                      <td key={column} className="border border-border p-0 align-top">
                        <button
                          type="button"
                          aria-label={`${key}${value ? `: ${value}` : " (empty)"}`}
                          data-testid="element-feedback-cell"
                          data-cell={key}
                          style={{ width: colWidthOf(column), height: rowHeight }}
                          className={`block truncate px-2 py-0.5 text-left outline-none hover:bg-menu-hover focus-visible:ring-2 focus-visible:ring-input-border-focused ${
                            commented.has(key) ? "bg-surface-hover font-medium" : ""
                          }`}
                          onClick={() => onChoose(() => buildCellTarget(sheet, reference))}
                        >
                          {value}
                        </button>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function SpreadsheetSheetView({
  snapshot,
  comments,
  onChoose,
}: {
  snapshot: ElementSnapshot;
  comments: readonly ElementComment[];
  onChoose: (build: () => ElementTarget) => void;
}) {
  const commented = new Set(
    comments.flatMap((comment) =>
      comment.anchor.target.type === "cell" ? [`${comment.anchor.target.sheet}!${comment.anchor.target.cell}`] : [],
    ),
  );
  return (
    <div className="space-y-4">
      {(snapshot.sheets ?? []).map((sheet) => (
        <ResizableSheetTable key={sheet.name} sheet={sheet} commented={commented} onChoose={onChoose} />
      ))}
    </div>
  );
}
