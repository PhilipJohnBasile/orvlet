// Emoji shortcodes in the composer (specs/composer-emoji-shortcodes.md, row 1914): a completed `:name:`
// at the caret becomes the emoji and a partial `:na` lists matching shortcodes. The setting
// `composerEmojiShortcodes` (default on) turns both off. Editor-local; the composer owns the state.
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $getNodeByKey,
  $getSelection,
  $isRangeSelection,
  COMMAND_PRIORITY_CRITICAL,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_ENTER_COMMAND,
  KEY_ESCAPE_COMMAND,
  KEY_TAB_COMMAND,
  TextNode,
  type LexicalEditor,
} from "lexical";
import { useEffect, useRef, useState } from "react";
import {
  completedEmojiShortcode,
  partialEmojiShortcode,
  suggestEmojiShortcodes,
  type EmojiSuggestion,
} from "@orvlet/shared";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";

/** Replaces a just-completed `:name:` before the caret with its emoji. Returns the unregister function. */
export function registerEmojiShortcodeReplacement(editor: LexicalEditor): () => void {
  return editor.registerNodeTransform(TextNode, (node) => {
    if (!node.isSimpleText()) return;
    const selection = $getSelection();
    if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
    if (selection.anchor.key !== node.getKey()) return;
    const before = node.getTextContent().slice(0, selection.anchor.offset);
    const match = completedEmojiShortcode(before);
    if (match) node.spliceText(match.start, match.length, match.emoji, true);
  });
}

interface OpenSuggestions {
  nodeKey: string;
  start: number;
  end: number;
  items: EmojiSuggestion[];
}

function readOpenSuggestions(editor: LexicalEditor): OpenSuggestions | null {
  return editor.getEditorState().read(() => {
    const selection = $getSelection();
    if (!$isRangeSelection(selection) || !selection.isCollapsed()) return null;
    const node = selection.anchor.getNode();
    if (!(node instanceof TextNode) || !node.isSimpleText()) return null;
    const before = node.getTextContent().slice(0, selection.anchor.offset);
    const partial = partialEmojiShortcode(before);
    if (!partial) return null;
    const items = suggestEmojiShortcodes(partial.query);
    if (items.length === 0) return null;
    return { nodeKey: node.getKey(), start: partial.start, end: selection.anchor.offset, items };
  });
}

function insertSuggestion(editor: LexicalEditor, open: OpenSuggestions, item: EmojiSuggestion): void {
  editor.update(() => {
    const node = $getNodeByKey(open.nodeKey);
    if (node instanceof TextNode && node.isAttached()) {
      node.spliceText(open.start, open.end - open.start, item.emoji, true);
    }
  });
}

export function EmojiShortcodePlugin({ disabled }: { disabled?: boolean }) {
  const [editor] = useLexicalComposerContext();
  const enabled = useOptionalSettingsSnapshot()?.composerEmojiShortcodes !== false && !disabled;
  const [open, setOpen] = useState<OpenSuggestions | null>(null);
  const [index, setIndex] = useState(0);
  const openRef = useRef(open);
  const indexRef = useRef(index);
  openRef.current = open;
  indexRef.current = index;

  useEffect(() => {
    if (!enabled) {
      setOpen(null);
      return undefined;
    }
    const unregisterReplace = registerEmojiShortcodeReplacement(editor);
    const unregisterListener = editor.registerUpdateListener(() => {
      const next = readOpenSuggestions(editor);
      setOpen((previous) => {
        if (!next) return previous === null ? previous : null;
        if (previous && previous.start === next.start && previous.items.length === next.items.length && previous.items[0]?.name === next.items[0]?.name) return next;
        setIndex(0);
        return next;
      });
    });
    const accept = () => {
      const current = openRef.current;
      const item = current?.items[indexRef.current];
      if (!current || !item) return false;
      insertSuggestion(editor, current, item);
      setOpen(null);
      return true;
    };
    const move = (delta: number) => () => {
      const current = openRef.current;
      if (!current) return false;
      setIndex((value) => (value + delta + current.items.length) % current.items.length);
      return true;
    };
    const unregisterKeys = [
      editor.registerCommand(KEY_ENTER_COMMAND, (event) => (accept() ? (event?.preventDefault(), true) : false), COMMAND_PRIORITY_CRITICAL),
      editor.registerCommand(KEY_TAB_COMMAND, (event) => (accept() ? (event.preventDefault(), true) : false), COMMAND_PRIORITY_CRITICAL),
      editor.registerCommand(KEY_ARROW_DOWN_COMMAND, (event) => (move(1)() ? (event.preventDefault(), true) : false), COMMAND_PRIORITY_CRITICAL),
      editor.registerCommand(KEY_ARROW_UP_COMMAND, (event) => (move(-1)() ? (event.preventDefault(), true) : false), COMMAND_PRIORITY_CRITICAL),
      editor.registerCommand(KEY_ESCAPE_COMMAND, () => (openRef.current ? (setOpen(null), true) : false), COMMAND_PRIORITY_CRITICAL),
    ];
    return () => {
      unregisterReplace();
      unregisterListener();
      for (const unregister of unregisterKeys) unregister();
    };
  }, [editor, enabled]);

  if (!enabled || !open) return null;
  return (
    <div
      className="absolute bottom-full left-0 z-30 mb-2 w-64 rounded-lg border border-popover-border bg-menu p-1 text-ui-sm text-foreground shadow-md"
      data-testid="composer-emoji-suggestions"
    >
      <ul role="listbox" aria-label="Emoji shortcodes">
        {open.items.map((item, position) => (
          <li
            key={item.name}
            role="option"
            aria-selected={position === index}
            className={`flex items-center gap-2 rounded px-2 py-1 ${position === index ? "bg-menu-hover" : ""}`}
            onMouseDown={(event) => {
              event.preventDefault();
              insertSuggestion(editor, open, item);
              setOpen(null);
            }}
          >
            <span aria-hidden="true">{item.emoji}</span>
            <span className="truncate">:{item.name}:</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
