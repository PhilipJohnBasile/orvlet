// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Replaces the composer's text with plain paragraphs (blank-line separated) and puts the caret at the end.
import { $createParagraphNode, $createTextNode, $getRoot, type LexicalEditor } from "lexical";
import { PROGRAMMATIC_UPDATE_TAG } from "@/lib/editorUpdateTags.js";

export function replaceComposerText(editor: LexicalEditor, text: string, tag = PROGRAMMATIC_UPDATE_TAG) {
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      for (const line of text.split("\n\n")) {
        const paragraph = $createParagraphNode();
        if (line) paragraph.append($createTextNode(line));
        root.append(paragraph);
      }
      root.getLastChild()?.selectEnd();
    },
    { tag },
  );
}
