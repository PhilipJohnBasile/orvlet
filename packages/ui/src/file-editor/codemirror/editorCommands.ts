// Editor commands and the key map (specs/file-editor.md, "Key bindings"). Bindings the app already
// uses at window level (they are handled before the editor sees the key) are not repeated here.
import { EditorSelection, type EditorState, type StateCommand } from "@codemirror/state";
import type { KeyBinding } from "@codemirror/view";
import {
  addCursorAbove,
  addCursorBelow,
  indentLess,
  indentMore,
  toggleBlockComment,
  toggleComment,
} from "@codemirror/commands";
import { getIndentUnit, indentString, matchBrackets } from "@codemirror/language";
import { selectSelectionMatches } from "@codemirror/search";
import { jumpToNextChange, jumpToPreviousChange } from "./gitGutters.js";
import { closeGoToLine, openGoToLine } from "./gotoLinePanel.js";
import { openFindAndReplace, useSelectionForFind } from "./searchPanel.js";

/** ⇧⌥I: a cursor at the end of every line each selection covers. */
export const addCursorsAtLineEnds: StateCommand = ({ state, dispatch }) => {
  const ranges = [];
  for (const range of state.selection.ranges) {
    const first = state.doc.lineAt(range.from).number;
    let last = state.doc.lineAt(range.to).number;
    // A selection ending at the start of a line does not include that line.
    if (last > first && state.doc.line(last).from === range.to) last -= 1;
    for (let line = first; line <= last; line += 1) ranges.push(EditorSelection.cursor(state.doc.line(line).to));
  }
  if (ranges.length === 0) return false;
  dispatch(state.update({ selection: EditorSelection.create(ranges), scrollIntoView: true, userEvent: "select" }));
  return true;
};

const OPENERS = "([{";
const CLOSERS = ")]}";

/** The innermost bracket pair enclosing [from, to), as the positions of its two brackets. */
export function enclosingBrackets(state: EditorState, from: number, to: number): { open: number; close: number } | null {
  const depth = [0, 0, 0];
  const text = state.doc;
  for (let position = from - 1; position >= 0 && from - position < 100_000; position -= 1) {
    const character = text.sliceString(position, position + 1);
    const closer = CLOSERS.indexOf(character);
    if (closer !== -1) {
      depth[closer]! += 1;
      continue;
    }
    const opener = OPENERS.indexOf(character);
    if (opener === -1) continue;
    if (depth[opener]! > 0) {
      depth[opener]! -= 1;
      continue;
    }
    const match = matchBrackets(state, position, 1);
    if (match?.matched && match.end && match.end.from >= to) return { open: position, close: match.end.from };
  }
  return null;
}

/** ⌃⌘M: select inside the enclosing brackets; again, the next enclosing pair. */
export const selectInsideBrackets: StateCommand = ({ state, dispatch }) => {
  const main = state.selection.main;
  let pair = enclosingBrackets(state, main.from, main.to);
  if (pair && pair.open + 1 === main.from && pair.close === main.to) {
    pair = enclosingBrackets(state, pair.open, pair.close + 1);
  }
  if (!pair) return false;
  dispatch(state.update({ selection: EditorSelection.single(pair.open + 1, pair.close), scrollIntoView: true, userEvent: "select" }));
  return true;
};

/** Tab: insert one indentation unit at each empty cursor, indent the lines of a selection. */
export const insertIndentOrIndentMore: StateCommand = (target) => {
  const { state, dispatch } = target;
  if (state.selection.ranges.some((range) => !range.empty)) return indentMore(target);
  const unit = indentString(state, getIndentUnit(state));
  dispatch(state.update(state.replaceSelection(unit), { scrollIntoView: true, userEvent: "input.indent" }));
  return true;
};

/**
 * Orvlet's editor bindings on top of CodeMirror's defaults. Keys that the app binds at window level
 * (⌘/ Keyboard Shortcuts, ⇧⌘L Switch Theme, ⌘[ / ⌘] Back / Forward, ⌥⌘↑ / ⌥⌘↓ previous / next
 * prompt, ⌃M model menu, ⌃T thought level) never reach the editor; alternatives are listed here.
 */
export const orvletEditorKeymap: readonly KeyBinding[] = [
  { key: "Tab", run: insertIndentOrIndentMore, shift: indentLess },
  { key: "Ctrl-Alt-e", mac: "Ctrl-Cmd-e", run: selectSelectionMatches, preventDefault: true },
  { key: "Ctrl-g", run: openGoToLine, preventDefault: true },
  { key: "Alt-Mod-g", run: openGoToLine, preventDefault: true },
  { key: "Escape", run: closeGoToLine },
  { key: "Mod-Alt-/", run: toggleBlockComment, preventDefault: true },
  { key: "Ctrl-/", run: toggleComment, preventDefault: true },
  { key: "Mod-Alt-f", run: openFindAndReplace, preventDefault: true },
  { key: "Mod-e", run: useSelectionForFind, preventDefault: true },
  { key: "Shift-Alt-i", run: addCursorsAtLineEnds, preventDefault: true },
  { key: "Ctrl-Alt-m", mac: "Ctrl-Cmd-m", run: selectInsideBrackets, preventDefault: true },
  { key: "Ctrl-\\", run: jumpToNextChange, preventDefault: true },
  { key: "Ctrl-|", run: jumpToPreviousChange, preventDefault: true },
  { key: "Ctrl-Alt-ArrowUp", run: addCursorAbove, preventDefault: true },
  { key: "Ctrl-Alt-ArrowDown", run: addCursorBelow, preventDefault: true },
];

