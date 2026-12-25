/**
 * Dictation target for the composer's Lexical editor (specs/voice-input.md). The tracked range is
 * a text node key plus the end offset of the inserted text; it is re-validated before each
 * replacement, so an edit by the user ends it instead of overwriting their text.
 */
import {
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  HISTORY_MERGE_TAG,
  type LexicalEditor,
} from "lexical";
import { PROGRAMMATIC_UPDATE_TAG } from "@/lib/editorUpdateTags.js";
import { DictationTextTracker, dictationPrefix, type DictationTarget } from "@/lib/dictationInsertion.js";

interface LexicalDictationAnchor {
  key: string;
  /** End offset of the inserted text inside the node. */
  offset: number;
  inserted: string;
  prefix: string;
}

/** Text of the paragraph before the collapsed selection point (for the leading space decision). */
function $textBeforeSelection(): string {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return "";
  const point = selection.isBackward() ? selection.focus : selection.anchor;
  const node = point.getNode();
  if (!$isTextNode(node)) {
    const block = node.getTopLevelElement?.() ?? null;
    return block ? block.getTextContent() : "";
  }
  let text = node.getTextContent().slice(0, point.offset);
  let sibling = node.getPreviousSibling();
  while (sibling) {
    text = sibling.getTextContent() + text;
    sibling = sibling.getPreviousSibling();
  }
  return text;
}

export function createLexicalDictationTarget(getEditor: () => LexicalEditor | null): DictationTarget {
  let anchor: LexicalDictationAnchor | null = null;
  let tracker = new DictationTextTracker();
  let updates = 0;

  /** Selects the tracked range; false when the user changed it. Runs inside an update. */
  const $selectAnchor = (current: LexicalDictationAnchor): boolean => {
    const node = $getNodeByKey(current.key);
    if (!$isTextNode(node)) return false;
    const start = current.offset - current.inserted.length;
    if (start < 0 || node.getTextContent().slice(start, current.offset) !== current.inserted) return false;
    node.select(start, current.offset);
    return true;
  };

  const readAnchor = (editor: LexicalEditor, inserted: string, prefix: string): LexicalDictationAnchor | null => {
    let next: LexicalDictationAnchor | null = null;
    editor.getEditorState().read(() => {
      const selection = $getSelection();
      if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
      next = { key: selection.anchor.key, offset: selection.anchor.offset, inserted, prefix };
    });
    return next;
  };

  const write = (text: string): void => {
    const editor = getEditor();
    if (!editor) return;
    let valid = false;
    if (anchor) {
      const current = anchor;
      editor.getEditorState().read(() => {
        const node = $getNodeByKey(current.key);
        const start = current.offset - current.inserted.length;
        valid =
          $isTextNode(node) && start >= 0 && node.getTextContent().slice(start, current.offset) === current.inserted;
      });
      if (!valid) {
        tracker.anchorLost();
        anchor = null;
      }
    }
    const segment = tracker.segmentFor(text);
    let prefix = anchor?.prefix ?? "";
    let inserted = "";
    editor.update(
      () => {
        if (anchor && $selectAnchor(anchor)) {
          inserted = segment ? prefix + segment : "";
        } else {
          let selection = $getSelection();
          if (!$isRangeSelection(selection)) {
            $getRoot().selectEnd();
            selection = $getSelection();
          }
          if (!$isRangeSelection(selection)) return;
          if (!selection.isCollapsed()) selection.removeText();
          prefix = dictationPrefix($textBeforeSelection());
          inserted = segment ? prefix + segment : "";
        }
        const selection = $getSelection();
        if ($isRangeSelection(selection)) selection.insertText(inserted);
      },
      {
        discrete: true,
        // One undo step for the whole dictation instead of one per partial result.
        tag: updates > 0 ? [PROGRAMMATIC_UPDATE_TAG, HISTORY_MERGE_TAG] : PROGRAMMATIC_UPDATE_TAG,
      },
    );
    updates += 1;
    anchor = readAnchor(editor, inserted, prefix);
  };

  return {
    begin() {
      anchor = null;
      tracker = new DictationTextTracker();
      updates = 0;
    },
    update: write,
    commit() {
      anchor = null;
    },
    revert() {
      const editor = getEditor();
      const current = anchor;
      anchor = null;
      if (!editor || !current || !current.inserted) return;
      editor.update(
        () => {
          if (!$selectAnchor(current)) return;
          const selection = $getSelection();
          if ($isRangeSelection(selection)) selection.removeText();
        },
        { discrete: true, tag: [PROGRAMMATIC_UPDATE_TAG, HISTORY_MERGE_TAG] },
      );
    },
  };
}
