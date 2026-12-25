// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Accessible pointer-drag, double-click auto-fit, and keyboard resize handle shared by
// CsvGrid and SpreadsheetSheetView (specs/forge-files-worktree-dx.md).
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import {
  SPREADSHEET_COL_KEY_STEP,
  SPREADSHEET_MAX_COL_WIDTH,
  SPREADSHEET_MAX_ROW_HEIGHT,
  SPREADSHEET_MIN_COL_WIDTH,
  SPREADSHEET_MIN_ROW_HEIGHT,
  SPREADSHEET_ROW_KEY_STEP,
  type TrackAxis,
} from "./spreadsheetTrackSizing.js";

export function SpreadsheetResizeHandle({
  axis,
  label,
  size,
  testId,
  onResize,
  onAutoFit,
  onReset,
}: {
  axis: TrackAxis;
  label: string;
  size: number;
  testId: string;
  onResize: (nextSize: number) => void;
  onAutoFit: () => void;
  onReset: () => void;
}) {
  const isColumn = axis === "column";
  const min = isColumn ? SPREADSHEET_MIN_COL_WIDTH : SPREADSHEET_MIN_ROW_HEIGHT;
  const max = isColumn ? SPREADSHEET_MAX_COL_WIDTH : SPREADSHEET_MAX_ROW_HEIGHT;

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const startCoord = isColumn ? event.clientX : event.clientY;
    const startSize = size;
    const onMove = (moveEvent: Event) => {
      const pointer = moveEvent as MouseEvent;
      const delta = (isColumn ? pointer.clientX : pointer.clientY) - startCoord;
      onResize(startSize + delta);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const decreaseKey = isColumn ? "ArrowLeft" : "ArrowUp";
    const increaseKey = isColumn ? "ArrowRight" : "ArrowDown";
    const step = (isColumn ? SPREADSHEET_COL_KEY_STEP : SPREADSHEET_ROW_KEY_STEP) * (event.shiftKey ? 3 : 1);
    if (event.key === increaseKey) {
      event.preventDefault();
      event.stopPropagation();
      onResize(size + step);
    } else if (event.key === decreaseKey) {
      event.preventDefault();
      event.stopPropagation();
      onResize(size - step);
    } else if (event.key === "Home" || event.key === "Delete" || event.key === "0") {
      event.preventDefault();
      event.stopPropagation();
      onReset();
    }
  };

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation={isColumn ? "vertical" : "horizontal"}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={size}
      data-testid={testId}
      className={
        isColumn
          ? "absolute inset-y-0 right-0 w-1.5 cursor-col-resize hover:bg-primary/40 focus-visible:bg-primary/60 focus-visible:outline-none"
          : "absolute inset-x-0 bottom-0 h-1.5 cursor-row-resize hover:bg-primary/40 focus-visible:bg-primary/60 focus-visible:outline-none"
      }
      onPointerDown={handlePointerDown}
      onDoubleClick={(event) => {
        event.stopPropagation();
        onAutoFit();
      }}
      onKeyDown={handleKeyDown}
    />
  );
}
