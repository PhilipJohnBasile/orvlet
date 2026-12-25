// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { useEffect, useRef } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $getSelection,
  $isRangeSelection,
  $isNodeSelection,
  $setSelection,
  COMMAND_PRIORITY_HIGH,
  COPY_COMMAND,
  CUT_COMMAND,
  PASTE_COMMAND,
  type LexicalEditor,
} from "lexical";
import type {
  ComposerContextSnapshot,
  SerializedComposerSnapshot,
} from "@orvlet/shared/composer-context-clipboard";
import {
  $getAtomicPromptSelection,
  $getPromptSelectionMarkdown,
} from "@/mentions/promptSerialization.js";
import { $isCitationNode } from "@/mentions/nodes/CitationNode.js";
import {
  $readComposerSnapshotFiles,
  readComposerSnapshotFromClipboardData,
  type ComposerSnapshotBuildInput,
  writeComposerSnapshotToClipboardData,
} from "@/v4/composer/copySnapshot.js";

export interface PromptClipboardCallbacks {
  /** Build a structured snapshot from the selected text and the live editor's file mentions. */
  onBuildCopySnapshot?: (
    selectedMarkdown: string,
    files: ComposerSnapshotBuildInput["filePaths"],
  ) => SerializedComposerSnapshot | null;
  /** Restore structured context from an Orvlet composer snapshot. */
  onPasteSnapshot?: (snapshot: ComposerContextSnapshot) => boolean | void;
}

function registerPromptClipboard(
  editor: LexicalEditor,
  callbacksRef: { current: PromptClipboardCallbacks },
): () => void {
  const handle = (event: ClipboardEvent | KeyboardEvent | null, cut: boolean): boolean => {
    const selection = $getSelection();
    if (
      $isNodeSelection(selection) &&
      selection.getNodes().every($isCitationNode) &&
      selection.getNodes().length &&
      event &&
      "clipboardData" in event &&
      event.clipboardData
    ) {
      try {
        const plainText = selection.getNodes().map((node) => node.getTextContent()).join("");
        const snapshot = callbacksRef.current.onBuildCopySnapshot?.(plainText, [...$readComposerSnapshotFiles().values()]);
        if (snapshot) {
          writeComposerSnapshotToClipboardData(event.clipboardData, snapshot);
        } else {
          event.clipboardData.setData("text/plain", plainText);
        }
        if (cut && editor.isEditable()) for (const node of selection.getNodes()) node.remove();
      } catch {
        // A failed clipboard write must retain the draft.
      }
      event.preventDefault();
      return true;
    }
    if (
      !$isRangeSelection(selection) ||
      selection.isCollapsed() ||
      !event ||
      !("clipboardData" in event) ||
      !event.clipboardData
    )
      return false;
    const atomic = $getAtomicPromptSelection(selection);
    const markdown = $getPromptSelectionMarkdown(atomic);
    try {
      const files = $readComposerSnapshotFiles();
      const snapshot = callbacksRef.current.onBuildCopySnapshot?.(
        files.size ? $getPromptSelectionMarkdown(atomic, new Set(files.keys())) : markdown,
        [...files.values()],
      );
      if (snapshot) {
        writeComposerSnapshotToClipboardData(event.clipboardData, snapshot);
      } else {
        event.clipboardData.setData("text/plain", markdown);
      }
    } catch {
      // Consume failed copy/cut so PlainTextPlugin does not delete the selection on cut.
      event.preventDefault();
      return true;
    }
    event.preventDefault();
    if (cut && editor.isEditable()) {
      $setSelection(atomic);
      atomic.removeText();
    }
    return true;
  };

  const handlePaste = (event: ClipboardEvent | KeyboardEvent | InputEvent | null): boolean => {
    if (!editor.isEditable() || !callbacksRef.current.onPasteSnapshot) return false;
    if (!event || !("clipboardData" in event) || !event.clipboardData) return false;
    const snapshot = readComposerSnapshotFromClipboardData(event.clipboardData);
    if (!snapshot) return false;
    event.preventDefault();
    if (snapshot.text) {
      const selection = $getSelection();
      if ($isRangeSelection(selection)) {
        selection.insertText(snapshot.text);
      }
    }
    callbacksRef.current.onPasteSnapshot(snapshot);
    return true;
  };

  const unregisterCopy = editor.registerCommand(
    COPY_COMMAND,
    (event) => handle(event, false),
    COMMAND_PRIORITY_HIGH,
  );
  const unregisterCut = editor.registerCommand(
    CUT_COMMAND,
    (event) => handle(event, true),
    COMMAND_PRIORITY_HIGH,
  );
  const unregisterPaste = editor.registerCommand(
    PASTE_COMMAND,
    (event) => handlePaste(event),
    COMMAND_PRIORITY_HIGH,
  );
  return () => {
    unregisterCopy();
    unregisterCut();
    unregisterPaste();
  };
}

export function PromptClipboardPlugin({
  onBuildCopySnapshot,
  onPasteSnapshot,
}: PromptClipboardCallbacks = {}) {
  const [editor] = useLexicalComposerContext();
  const callbacksRef = useRef<PromptClipboardCallbacks>({
    onBuildCopySnapshot,
    onPasteSnapshot,
  });
  callbacksRef.current = { onBuildCopySnapshot, onPasteSnapshot };
  useEffect(() => registerPromptClipboard(editor, callbacksRef), [editor]);
  return null;
}
