// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3131: Markdown editing keys in the composer (Shift+Enter continues a list or quote, Tab and Shift+Tab nest
// list items or indent code inside a fence). Off when the plain-text composer setting is on. The draft stays the
// Markdown text that was typed.
import { useEffect } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $getRoot, $getSelection, $isRangeSelection, type LexicalEditor } from "lexical";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { $getPlainTextCaret, $getPlainTextOffsetOfPoint, $setPlainTextSelection } from "@/prompt-editor/lexicalPlainTextOffsets.js";
import { continueMarkdownLine, indentMarkdown, type MarkdownEdit } from "@/prompt-editor/markdownComposerEdits.js";

export function $applyEdit(edit: MarkdownEdit): void {
  $setPlainTextSelection(edit.start, edit.end);
  const selection = $getSelection();
  if ($isRangeSelection(selection)) {
    if (edit.insert === "") selection.removeText();
    else selection.insertRawText(edit.insert);
  }
  $setPlainTextSelection(edit.caret, edit.caret);
}

function computeEdit(editor: LexicalEditor, event: KeyboardEvent): MarkdownEdit | null {
  return editor.getEditorState().read(() => {
    const selection = $getSelection();
    if (!$isRangeSelection(selection)) return null;
    const text = $getRoot().getTextContent();
    const focus = $getPlainTextCaret();
    if (focus === null) return null;
    const anchor = $getPlainTextOffsetOfPoint(selection.anchor);
    const start = Math.min(anchor, focus);
    const end = Math.max(anchor, focus);
    if (event.key === "Enter") return start === end ? continueMarkdownLine(text, start) : null;
    return indentMarkdown(text, start, end, event.shiftKey);
  });
}

export function MarkdownEditingPlugin({ disabled }: { disabled?: boolean }) {
  const [editor] = useLexicalComposerContext();
  const plain = useOptionalSettingsSnapshot()?.composerPlainText === true;
  useEffect(() => {
    if (disabled || plain) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
      const isContinue = event.key === "Enter" && event.shiftKey;
      const isIndent = event.key === "Tab";
      if (!isContinue && !isIndent) return;
      const edit = computeEdit(editor, event);
      if (!edit) return;
      event.preventDefault();
      event.stopPropagation();
      editor.update(() => $applyEdit(edit), { discrete: true });
    };
    return editor.registerRootListener((root, previous) => {
      previous?.removeEventListener("keydown", onKeyDown, true);
      root?.addEventListener("keydown", onKeyDown, true);
    });
  }, [disabled, editor, plain]);
  return null;
}
