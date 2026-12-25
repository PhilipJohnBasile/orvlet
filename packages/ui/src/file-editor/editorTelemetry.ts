// Pure cursor telemetry & deduplicated cursor/diagnostics emitters for CodeEditorView.
import type { EditorState } from "@codemirror/state";
import {
  EMPTY_DIAGNOSTIC_SUMMARY,
  summarizeDiagnostics,
  type DiagnosticSummary,
} from "./codemirror/lsp/diagnostics.js";
import type { EditorCursorInfo } from "./EditorStatusBar.js";

/** Computes cursor position (1-based line/col) and selection counts from an EditorState. */
export function computeCursorInfo(state: EditorState): EditorCursorInfo {
  const main = state.selection.main;
  const line = state.doc.lineAt(main.head);
  const ranges = state.selection.ranges;
  let selectedChars = 0;
  let selectedLines = 0;
  for (const range of ranges) {
    if (range.empty) continue;
    selectedChars += range.to - range.from;
    const startLine = state.doc.lineAt(range.from).number;
    const endLine = state.doc.lineAt(range.to).number;
    selectedLines += endLine - startLine + 1;
  }
  return {
    line: line.number,
    column: main.head - line.from + 1,
    selectedChars,
    selectedLines,
    cursorCount: ranges.length,
  };
}

export interface EditorTelemetryEmitter {
  emitCursor(state: EditorState, callback: ((cursor: EditorCursorInfo) => void) | undefined): void;
  emitDiagnostics(state: EditorState, callback: ((summary: DiagnosticSummary) => void) | undefined): void;
}

/** Deduplicates cursor and diagnostics callbacks so unchanged values never trigger React re-renders. */
export function createEditorTelemetryEmitter(): EditorTelemetryEmitter {
  let lastCursor: EditorCursorInfo | null = null;
  let lastDiagnostics: DiagnosticSummary = EMPTY_DIAGNOSTIC_SUMMARY;
  return {
    emitCursor(state, callback) {
      if (!callback) return;
      const next = computeCursorInfo(state);
      if (
        lastCursor &&
        lastCursor.line === next.line &&
        lastCursor.column === next.column &&
        lastCursor.selectedChars === next.selectedChars &&
        lastCursor.selectedLines === next.selectedLines &&
        lastCursor.cursorCount === next.cursorCount
      ) {
        return;
      }
      lastCursor = next;
      callback(next);
    },
    emitDiagnostics(state, callback) {
      if (!callback) return;
      const next = summarizeDiagnostics(state);
      if (
        lastDiagnostics.errors === next.errors &&
        lastDiagnostics.warnings === next.warnings &&
        lastDiagnostics.info === next.info &&
        lastDiagnostics.hints === next.hints
      ) {
        return;
      }
      lastDiagnostics = next;
      callback(next);
    },
  };
}
