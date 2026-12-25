// The version on disk the draft is based on, and the changes made since (specs/file-editor.md, "Code
// editor" → Base document). Line data about the file on disk (git changes, blame) is placed on the
// base text and mapped through these changes, so it moves with typing.
import { ChangeSet, MapMode, StateEffect, StateField, Text, type EditorState } from "@codemirror/state";
import { minimalChange } from "./editorSetup.js";

interface BaseDocument {
  base: Text;
  /** Changes from `base` to the current document. */
  changes: ChangeSet;
}

export type BaseDocumentReset = Text | { base: Text; current: Text };

/** Resets the base (after a load, reload or save), preserving unsaved edits typed while saving. */
export const setBaseDocument = StateEffect.define<BaseDocumentReset>();

function buildBaseDocument(value: BaseDocumentReset): BaseDocument {
  if (value instanceof Text) {
    return { base: value, changes: ChangeSet.empty(value.length) };
  }
  const { base, current } = value;
  const baseStr = base.toString();
  const currentStr = current.toString();
  const diff = minimalChange(baseStr, currentStr);
  if (!diff) return { base, changes: ChangeSet.empty(base.length) };
  return { base, changes: ChangeSet.of(diff, base.length) };
}

export const baseDocumentField = StateField.define<BaseDocument>({
  create: (state) => ({ base: state.doc, changes: ChangeSet.empty(state.doc.length) }),
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setBaseDocument)) {
        return buildBaseDocument(effect.value);
      }
    }
    if (!transaction.docChanged) return value;
    return { base: value.base, changes: value.changes.compose(transaction.changes) };
  },
});

/**
 * The current position of the start of `line` (1-based) of the base text, or null when the line does
 * not exist or was deleted since.
 */
export function mapBaseLineStart(state: EditorState, line: number): number | null {
  const { base, changes } = state.field(baseDocumentField);
  if (line < 1 || line > base.lines) return null;
  const from = base.line(line).from;
  const mapped = changes.mapPos(from, 1, MapMode.TrackDel);
  return mapped === null ? null : state.doc.lineAt(mapped).from;
}

/** Whether the document equals the base text. */
export function isAtBase(state: EditorState): boolean {
  return state.field(baseDocumentField).changes.empty || state.doc.eq(state.field(baseDocumentField).base);
}
