// The imperative handle of the file editor's CodeMirror view (specs/file-editor.md): text, selection,
// one-change replacement, focus and find, for the toolbar actions around the editor.
import { useImperativeHandle, type Ref, type RefObject } from "react";
import { EditorSelection } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { nextDiagnostic, openLintPanel, previousDiagnostic } from "@codemirror/lint";
import { findNext, findPrevious, searchPanelOpen } from "@codemirror/search";
import type { CodeEditorHandle } from "./CodeEditorView.js";
import { jumpToNextChange, jumpToPreviousChange } from "./codemirror/gitGutters.js";
import { jumpToLineColumn, openGoToLine } from "./codemirror/gotoLinePanel.js";
import { openFindAndReplace, openFindPanel } from "./codemirror/searchPanel.js";
import { collectEditorSymbols } from "./codemirror/symbolOutline.js";

/**
 * Replaces [start, end) as one undoable editor change (specs/file-editor.md, "Selection edits"):
 * the text outside the range is untouched and the editor's undo history keeps every earlier edit.
 * `userEvent: "input.filter"` marks the change for history grouping like other filtered inputs.
 */
export function replaceEditorRange(
  view: Pick<EditorView, "state" | "dispatch" | "focus"> | null,
  start: number,
  end: number,
  text: string,
): boolean {
  if (!view || start < 0 || end < start || end > view.state.doc.length) return false;
  view.dispatch({
    changes: { from: start, to: end, insert: text },
    selection: EditorSelection.cursor(start + text.length),
    userEvent: "input.filter",
    scrollIntoView: true,
  });
  view.focus();
  return true;
}

export function useCodeEditorHandle(handleRef: Ref<CodeEditorHandle>, viewRef: RefObject<EditorView | null>): void {
  useImperativeHandle(
    handleRef,
    () => ({
      getText: () => viewRef.current?.state.doc.toString() ?? "",
      getSelection: () => {
        const main = viewRef.current?.state.selection.main;
        return { start: main?.from ?? 0, end: main?.to ?? 0 };
      },
      replaceRange: (start, end, text) => replaceEditorRange(viewRef.current, start, end, text),
      focus: () => viewRef.current?.focus(),
      openFind: () => {
        const view = viewRef.current;
        if (view) openFindPanel(view);
      },
      openFindAndReplace: () => {
        const view = viewRef.current;
        if (view) openFindAndReplace(view);
      },
      openGoToLine: () => {
        const view = viewRef.current;
        if (view) openGoToLine(view);
      },
      jumpTo: (line, column = 1) => {
        const view = viewRef.current;
        if (!view) return;
        jumpToLineColumn(view, line, column);
        view.focus();
      },
      findNext: (backwards) => {
        const view = viewRef.current;
        if (view) (backwards ? findPrevious : findNext)(view);
      },
      isFindOpen: () => {
        const view = viewRef.current;
        return view ? searchPanelOpen(view.state) : false;
      },
      openProblemsPanel: () => {
        const view = viewRef.current;
        if (view) openLintPanel(view);
      },
      nextProblem: () => {
        const view = viewRef.current;
        if (view) nextDiagnostic(view);
      },
      previousProblem: () => {
        const view = viewRef.current;
        if (view) previousDiagnostic(view);
      },
      jumpToNextChange: () => {
        const view = viewRef.current;
        if (view) jumpToNextChange(view);
      },
      jumpToPreviousChange: () => {
        const view = viewRef.current;
        if (view) jumpToPreviousChange(view);
      },
      collectSymbols: async (fileName) => {
        const view = viewRef.current;
        if (!view) return { source: "none", symbols: [] };
        return collectEditorSymbols(view, fileName);
      },
    }),
    [],
  );
}
