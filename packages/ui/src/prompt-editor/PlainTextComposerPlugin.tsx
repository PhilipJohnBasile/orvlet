import { useEffect } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $getRoot,
  $getSelection,
  $isParagraphNode,
  $isRangeSelection,
  $nodesOfType,
  COMMAND_PRIORITY_CRITICAL,
  FORMAT_ELEMENT_COMMAND,
  FORMAT_TEXT_COMMAND,
  HISTORY_MERGE_TAG,
  INDENT_CONTENT_COMMAND,
  OUTDENT_CONTENT_COMMAND,
  ParagraphNode,
  SKIP_SELECTION_FOCUS_TAG,
  TextNode,
  type LexicalEditor,
} from "lexical";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { $isPromptMentionNode, PromptMentionNode } from "@/mentions/nodes/PromptMentionNode.js";
import { CitationNode } from "@/mentions/nodes/CitationNode.js";

function needsProjection(plain: boolean): boolean {
  const root = $getRoot();
  return (
    $nodesOfType(CitationNode).some((node) => node.isPlainText() !== plain) ||
    root
      .getAllTextNodes()
      .some(
        (node) =>
          ($isPromptMentionNode(node) && node.isPlainText() !== plain) ||
          (plain && (node.getFormat() !== 0 || node.getStyle() !== "")),
      ) ||
    (plain &&
      root
        .getChildren()
        .some(
          (node) =>
            $isParagraphNode(node) &&
            (node.getFormat() !== 0 || node.getIndent() !== 0 || node.getStyle() !== ""),
        ))
  );
}

function projectText(node: TextNode, plain: boolean) {
  if ($isPromptMentionNode(node) && node.isPlainText() !== plain) {
    const previousLength = node.getTextContentSize();
    node.setPlainText(plain);
    const nextLength = node.getTextContentSize();
    const selection = $getSelection();
    if ($isRangeSelection(selection)) {
      // Full-token endpoints remain full-token endpoints; partial positions stay in bounds.
      for (const point of [selection.anchor, selection.focus]) {
        if (point.type !== "text" || point.key !== node.getKey()) continue;
        point.set(
          point.key,
          point.offset === previousLength ? nextLength : Math.min(point.offset, nextLength),
          "text",
        );
      }
    }
  }
  if (plain) {
    if (node.getFormat() !== 0) node.setFormat(0);
    if (node.getStyle() !== "") node.setStyle("");
  }
}

function projectParagraph(node: ParagraphNode, plain: boolean) {
  if (!plain) return;
  if (node.getFormat() !== 0) node.setFormat("");
  if (node.getIndent() !== 0) node.setIndent(0);
  if (node.getStyle() !== "") node.setStyle("");
}

/** Same editor and draft owner; every restored state is projected against the accepted preference. */
export function registerPlainTextComposer(editor: LexicalEditor, plain: boolean): () => void {
  let disposed = false;
  let composing = editor.isComposing();
  let scheduled = false;
  const canProject = () => !disposed && !composing && !editor.isComposing();
  const project = () => {
    if (!canProject()) return;
    editor.update(
      () => {
        if (!canProject()) return;
        for (const node of $getRoot().getAllTextNodes()) projectText(node, plain);
        for (const node of $nodesOfType(CitationNode)) node.setPlainText(plain);
        for (const node of $getRoot().getChildren()) {
          if ($isParagraphNode(node)) projectParagraph(node, plain);
        }
        const selection = $getSelection();
        if (plain && $isRangeSelection(selection)) {
          selection.format = 0;
          selection.style = "";
        }
      },
      { tag: [HISTORY_MERGE_TAG, SKIP_SELECTION_FOCUS_TAG] },
    );
  };
  const schedule = () => {
    if (scheduled || disposed) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      project();
    });
  };
  const startComposition = () => {
    composing = true;
  };
  const endComposition = () => {
    composing = false;
    schedule();
  };
  const unregisterRoot = editor.registerRootListener((root, previous) => {
    previous?.removeEventListener("compositionstart", startComposition, true);
    previous?.removeEventListener("compositionend", endComposition, true);
    root?.addEventListener("compositionstart", startComposition, true);
    root?.addEventListener("compositionend", endComposition, true);
  });
  const disposers = [
    unregisterRoot,
    editor.registerNodeTransform(TextNode, (node) => {
      if (canProject()) projectText(node, plain);
    }),
    editor.registerNodeTransform(PromptMentionNode, (node) => {
      if (canProject()) projectText(node, plain);
    }),
    ...(editor.hasNodes([CitationNode]) ? [editor.registerNodeTransform(CitationNode, (node) => {
      if (canProject()) node.setPlainText(plain);
    })] : []),
    editor.registerNodeTransform(ParagraphNode, (node) => {
      if (canProject()) projectParagraph(node, plain);
    }),
    // setEditorState (draft restore/undo) can replace a snapshot without marking all nodes dirty.
    editor.registerUpdateListener(({ editorState }) => {
      if (canProject() && editorState.read(() => needsProjection(plain))) schedule();
    }),
    editor.registerCommand(FORMAT_TEXT_COMMAND, () => plain, COMMAND_PRIORITY_CRITICAL),
    editor.registerCommand(FORMAT_ELEMENT_COMMAND, () => plain, COMMAND_PRIORITY_CRITICAL),
    editor.registerCommand(INDENT_CONTENT_COMMAND, () => plain, COMMAND_PRIORITY_CRITICAL),
    editor.registerCommand(OUTDENT_CONTENT_COMMAND, () => plain, COMMAND_PRIORITY_CRITICAL),
  ];
  schedule();
  return () => {
    disposed = true;
    for (const dispose of disposers) dispose();
  };
}

export function PlainTextComposerPlugin() {
  const [editor] = useLexicalComposerContext();
  const plain = useOptionalSettingsSnapshot()?.composerPlainText === true;
  useEffect(() => registerPlainTextComposer(editor, plain), [editor, plain]);
  return null;
}
