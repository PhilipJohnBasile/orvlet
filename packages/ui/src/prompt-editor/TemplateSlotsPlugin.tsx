// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Template slot sessions in the Lexical composer (specs/prompt-template-slots.md): a picked prompt
// template is placed with every $1, $ARGUMENTS and ${1:-default} placeholder marked; Tab and
// Shift+Tab step through them, repeated placeholders mirror, Escape ends the session and untouched
// markers are removed when the message is sent. The pure session logic lives in
// @orvlet/shared/prompt-template-slots; this plugin only connects it to Lexical.
import { useEffect } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  COMMAND_PRIORITY_HIGH,
  HISTORY_MERGE_TAG,
  KEY_ESCAPE_COMMAND,
  KEY_TAB_COMMAND,
  type LexicalEditor,
} from "lexical";
import {
  applyTemplateSlotEdit,
  beginTemplateSlotSession,
  finalizeTemplateSlotSession,
  mirrorAllGroups,
  stepTemplateSlotSession,
  stripUnfilledMarkersByText,
  unfilledSlotMarkers,
  type TemplateSlotSessionState,
} from "@orvlet/shared/prompt-template-slots";
import { onBeginTemplateSlotsRequest } from "@/lib/templateSlotBus.js";
import {
  $getPlainTextCaret,
  $resolvePlainTextSpan,
  $setPlainTextSelection,
} from "@/prompt-editor/lexicalPlainTextOffsets.js";

const SESSION_TAG = "orvlet-template-slots";

const sessions = new WeakMap<LexicalEditor, { session: TemplateSlotSessionState; value: string }>();
let lastFocusedEditor: LexicalEditor | null = null;

/** True while the composer has an open slot session. */
export function hasTemplateSlotSession(editor: LexicalEditor): boolean {
  return sessions.has(editor);
}

/**
 * The text to send: untouched markers removed, mirrored groups filled. `markdown` may differ from the
 * plain text (mention tokens), so markers are removed by their text when the offsets do not match.
 */
export function finalizeTemplateSlotText(editor: LexicalEditor, markdown: string): string {
  const entry = sessions.get(editor);
  if (!entry) return markdown;
  const plain = editor.getEditorState().read(() => $getRoot().getTextContent());
  if (plain === entry.value && plain === markdown) {
    return finalizeTemplateSlotSession(plain, entry.session);
  }
  const mirrored = mirrorAllGroups(entry.value, entry.session.slots);
  return stripUnfilledMarkersByText(markdown, unfilledSlotMarkers(mirrored.value, mirrored.slots));
}

function writeText(editor: LexicalEditor, text: string, selection: { start: number; end: number }) {
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      for (const line of text.split("\n\n")) {
        const paragraph = $createParagraphNode();
        if (line) paragraph.append($createTextNode(line));
        root.append(paragraph);
      }
      $setPlainTextSelection(selection.start, selection.end);
    },
    { tag: [SESSION_TAG, HISTORY_MERGE_TAG] },
  );
}

function paintHighlights(editor: LexicalEditor, entry: { session: TemplateSlotSessionState; value: string } | null) {
  const registry = (globalThis as { CSS?: { highlights?: Map<string, unknown> }; Highlight?: new (...ranges: Range[]) => unknown }).CSS?.highlights;
  const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  if (!registry || !HighlightCtor) return;
  const buckets: Record<string, Range[]> = { "orvlet-slot-unfilled": [], "orvlet-slot-filled": [], "orvlet-slot-active": [] };
  if (entry) {
    editor.getEditorState().read(() => {
      entry.session.slots.forEach((slot, index) => {
        const range = rangeForSlot(editor, slot.start, slot.end);
        if (!range) return;
        const bucket = index === entry.session.activeIndex ? "orvlet-slot-active" : slot.filled ? "orvlet-slot-filled" : "orvlet-slot-unfilled";
        buckets[bucket]?.push(range);
      });
    });
  }
  for (const [name, ranges] of Object.entries(buckets)) {
    if (ranges.length > 0) registry.set(name, new HighlightCtor(...ranges));
    else registry.delete(name);
  }
}

/** DOM range of a slot inside one text node (a slot never spans nodes in template text). */
function rangeForSlot(editor: LexicalEditor, start: number, end: number): Range | null {
  if (typeof document === "undefined") return null;
  const span = $resolvePlainTextSpan(start, end);
  const element = span ? editor.getElementByKey(span.key) : null;
  const text = element?.firstChild;
  if (!span || !text) return null;
  const range = document.createRange();
  range.setStart(text, span.startOffset);
  range.setEnd(text, span.endOffset);
  return range;
}

export function TemplateSlotsPlugin({ disabled = false }: { disabled?: boolean }) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    if (disabled) return undefined;
    const root = editor.getRootElement();
    const markFocused = () => {
      lastFocusedEditor = editor;
    };
    root?.addEventListener("focus", markFocused);
    const unregisterBegin = onBeginTemplateSlotsRequest((template) => {
      if (lastFocusedEditor !== editor) return false;
      const begun = beginTemplateSlotSession(template);
      if (begun.session) sessions.set(editor, { session: begun.session, value: begun.value });
      else sessions.delete(editor);
      writeText(editor, begun.value, begun.selection);
      editor.focus();
      return true;
    });
    const end = () => {
      sessions.delete(editor);
      paintHighlights(editor, null);
    };
    const unregisterTab = editor.registerCommand(
      KEY_TAB_COMMAND,
      (event: KeyboardEvent) => {
        const entry = sessions.get(editor);
        if (!entry || event.isComposing) return false;
        event.preventDefault();
        const stepped = stepTemplateSlotSession(entry.value, entry.session, event.shiftKey ? -1 : 1);
        if (stepped.session) sessions.set(editor, { session: stepped.session, value: stepped.value });
        writeText(editor, stepped.value, stepped.selection);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterEscape = editor.registerCommand(
      KEY_ESCAPE_COMMAND,
      () => {
        if (!sessions.has(editor)) return false;
        end();
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterUpdate = editor.registerUpdateListener(({ editorState, tags }) => {
      const entry = sessions.get(editor);
      if (!entry) return;
      let value = "";
      let caret: number | null = null;
      editorState.read(() => {
        value = $getRoot().getTextContent();
        caret = $getPlainTextCaret();
      });
      if (tags.has(SESSION_TAG)) {
        sessions.set(editor, { session: entry.session, value });
        paintHighlights(editor, { session: entry.session, value });
        return;
      }
      if (value === entry.value) {
        paintHighlights(editor, entry);
        return;
      }
      if (value.length === 0) {
        end();
        return;
      }
      const next = applyTemplateSlotEdit(entry.value, value, caret ?? value.length, entry.session);
      if (!next) {
        end();
        return;
      }
      sessions.set(editor, { session: next, value });
      paintHighlights(editor, { session: next, value });
    });
    return () => {
      root?.removeEventListener("focus", markFocused);
      unregisterBegin();
      unregisterTab();
      unregisterEscape();
      unregisterUpdate();
      sessions.delete(editor);
      paintHighlights(editor, null);
      if (lastFocusedEditor === editor) lastFocusedEditor = null;
    };
  }, [disabled, editor]);

  return null;
}
