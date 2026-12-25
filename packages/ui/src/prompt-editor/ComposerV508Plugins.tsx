// Composer plugins for specs/composer-v508-draft-history-quote-paste.md and the ghost-text next
// prompt (specs/prompt-suggestions.md, row 1664): the cleared-draft keys, prompt-history search,
// rich and plain paste, and ghost text. Editor-local behaviour only; the composer owns the state.
import { parseTaskLinkText } from "@/lib/taskLinkChip.js";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $getRoot,
  $getSelection,
  $isRangeSelection,
  COMMAND_PRIORITY_CRITICAL,
  KEY_ARROW_UP_COMMAND,
  KEY_ESCAPE_COMMAND,
  KEY_TAB_COMMAND,
  type LexicalEditor,
} from "lexical";
import { useEffect, useRef, useState } from "react";
import { $getPromptMarkdown } from "@/mentions/promptSerialization.js";
import { HISTORY_NAVIGATION_UPDATE_TAG, PROGRAMMATIC_UPDATE_TAG } from "@/lib/editorUpdateTags.js";
import { htmlPasteToMarkdown } from "@/lib/htmlPasteToMarkdown.js";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";
import { matchesShortcutBinding } from "@/shortcuts/bindings.js";
import { logger } from "@/logger.js";
import { replaceComposerText } from "@/prompt-editor/composerText.js";
import { PromptHistorySearchPlugin } from "@/prompt-editor/PromptHistorySearchPlugin.js";
import type { ComposerV508Extensions } from "@/prompt-editor/composerV508Types.js";

export { HISTORY_SEARCH_MAX_RESULTS, type ComposerV508Extensions } from "@/prompt-editor/composerV508Types.js";
export const CLEARED_DRAFT_TAG = "orvlet-cleared-draft";

function editorText(editor: LexicalEditor): string {
  return editor.getEditorState().read(() => $getPromptMarkdown());
}


/** Inserts text at the cursor; newlines become line breaks. */
export function insertAtSelection(editor: LexicalEditor, text: string, atEnd = false) {
  editor.update(() => {
    let selection = atEnd ? null : $getSelection();
    if (!$isRangeSelection(selection)) selection = $getRoot().selectEnd();
    if ($isRangeSelection(selection)) selection.insertRawText(text);
  });
}

/** Row 1649: the clear key, select-all delete, and ArrowUp restore before prompt history. */
export function ClearedDraftPlugin({ extensions, disabled }: { extensions: ComposerV508Extensions; disabled?: boolean }) {
  const [editor] = useLexicalComposerContext();
  const ref = useRef(extensions);
  ref.current = extensions;
  useEffect(() => {
    if (disabled) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-citation-chip]")) return;
      const current = ref.current;
      if (current.onStashShortcut && !event.isComposing && current.bindings.composerStashDraft?.some((binding) => matchesShortcutBinding(event, binding))) {
        event.preventDefault();
        event.stopPropagation();
        current.onStashShortcut();
        return;
      }
      if (!current.onClearDraft || event.isComposing) return;
      if (!current.bindings.composerClearDraft.some((binding) => matchesShortcutBinding(event, binding))) return;
      // Where Ctrl is the command key, Ctrl+C with selected text keeps copying.
      if (!isAppleKeyboardPlatform() && !(window.getSelection()?.isCollapsed ?? true)) return;
      event.preventDefault();
      event.stopPropagation();
      const text = editorText(editor);
      const editorStateJson = JSON.stringify(editor.getEditorState().toJSON());
      current.onClearDraft({ text, editorStateJson, withAttachments: true });
      replaceComposerText(editor, "", CLEARED_DRAFT_TAG);
    };
    return editor.registerRootListener((root, previous) => {
      previous?.removeEventListener("keydown", onKeyDown, true);
      root?.addEventListener("keydown", onKeyDown, true);
    });
  }, [disabled, editor]);
  // A user edit that empties a draft of two or more characters saves its text.
  useEffect(() => {
    if (disabled) return undefined;
    let previousText = editorText(editor);
    let previousJson = JSON.stringify(editor.getEditorState().toJSON());
    return editor.registerUpdateListener(({ editorState, prevEditorState, tags }) => {
      const text = editorState.read(() => $getPromptMarkdown());
      const userEdit = !tags.has(PROGRAMMATIC_UPDATE_TAG) && !tags.has(HISTORY_NAVIGATION_UPDATE_TAG) && !tags.has(CLEARED_DRAFT_TAG);
      if (userEdit && text === "" && previousText.trim().length >= 2 && prevEditorState) {
        ref.current.onClearDraft?.({ text: previousText, editorStateJson: previousJson, withAttachments: false });
      }
      previousText = text;
      previousJson = JSON.stringify(editorState.toJSON());
    });
  }, [disabled, editor]);
  useEffect(
    () =>
      editor.registerCommand(
        KEY_ARROW_UP_COMMAND,
        (event: KeyboardEvent | null) => {
          if (disabled || !event || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return false;
          if (editorText(editor).length > 0) return false;
          if (!ref.current.restoreClearedDraft?.()) return false;
          event.preventDefault();
          return true;
        },
        COMMAND_PRIORITY_CRITICAL,
      ),
    [disabled, editor],
  );
  return null;
}

/** Row 1684: HTML with links pastes as Markdown; Shift+Mod+V pastes plain text only. */
export function RichPastePlugin({ extensions, disabled }: { extensions: ComposerV508Extensions; disabled?: boolean }) {
  const [editor] = useLexicalComposerContext();
  const ref = useRef(extensions);
  ref.current = extensions;
  useEffect(() => {
    if (disabled) return undefined;
    const onPaste = (event: ClipboardEvent) => {
      // An earlier handler (attachments, large text) already took it.
      if (event.defaultPrevented || !event.clipboardData) return;
      const data = event.clipboardData;
      if (Array.from(data.items ?? []).some((item) => item.kind === "file") || (data.files?.length ?? 0) > 0) return;
      // Row 3147: a pasted task link becomes a task chip that opens the task.
      const pastedText = data.getData("text/plain");
      if (ref.current.onPasteTaskLink && pastedText && parseTaskLinkText(pastedText) && ref.current.onPasteTaskLink(pastedText.trim())) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      // Row 3139: a pasted pull request URL becomes a chip again, with its title fetched for this draft.
      if (pastedText && /^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/\d+\/?$/u.test(pastedText.trim()) && ref.current.onPastePullRequestLink?.(pastedText.trim())) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      const html = data.getData("text/html");
      if (!html) return;
      const markdown = htmlPasteToMarkdown(html);
      if (markdown === null) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      insertAtSelection(editor, markdown);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || !ref.current.bindings.composerPastePlainText.some((binding) => matchesShortcutBinding(event, binding))) return;
      event.preventDefault();
      event.stopPropagation();
      void navigator.clipboard
        .readText()
        .then((text) => {
          if (text) insertAtSelection(editor, text);
        })
        .catch((error: unknown) => logger.warn("[composer] plain-text paste could not read the clipboard", { error: String(error) }));
    };
    return editor.registerRootListener((root, previous) => {
      previous?.removeEventListener("paste", onPaste, true);
      previous?.removeEventListener("keydown", onKeyDown, true);
      root?.addEventListener("paste", onPaste, true);
      root?.addEventListener("keydown", onKeyDown, true);
    });
  }, [disabled, editor]);
  return null;
}

/** Row 1664: the next-prompt suggestion as ghost text; Tab inserts it unsent, Escape dismisses. */
export function GhostSuggestionPlugin({ extensions, disabled }: { extensions: ComposerV508Extensions; disabled?: boolean }) {
  const [editor] = useLexicalComposerContext();
  const suggestion = extensions.ghostSuggestion ?? null;
  const ref = useRef(suggestion);
  ref.current = suggestion;
  const [empty, setEmpty] = useState(() => editorText(editor).length === 0);
  useEffect(
    () =>
      editor.registerUpdateListener(({ editorState }) => {
        setEmpty(editorState.read(() => $getPromptMarkdown()).length === 0);
      }),
    [editor],
  );
  useEffect(() => {
    const root = editor.getRootElement();
    if (!root) return undefined;
    if (suggestion && empty) root.setAttribute("aria-description", `Suggested next prompt: ${suggestion.text}. Press Tab to use it.`);
    else root.removeAttribute("aria-description");
    return () => root.removeAttribute("aria-description");
  }, [editor, empty, suggestion]);
  useEffect(() => {
    if (disabled) return undefined;
    const unregisterTab = editor.registerCommand(
      KEY_TAB_COMMAND,
      (event: KeyboardEvent) => {
        const current = ref.current;
        if (!current || event.shiftKey || editorText(editor).length > 0) return false;
        event.preventDefault();
        replaceComposerText(editor, current.text);
        current.onAccept();
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );
    const unregisterEscape = editor.registerCommand(
      KEY_ESCAPE_COMMAND,
      () => {
        const current = ref.current;
        if (!current || editorText(editor).length > 0) return false;
        current.onDismiss();
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );
    return () => {
      unregisterTab();
      unregisterEscape();
    };
  }, [disabled, editor]);
  if (!suggestion || !empty) return null;
  return (
    <div
      aria-hidden="true"
      data-testid="composer-ghost-suggestion"
      className="pointer-events-none absolute left-0 top-0 line-clamp-2 text-ui-base leading-5 text-foreground-subtlest"
    >
      {suggestion.text}
      <span className="ml-2 rounded border border-border px-1 text-ui-xs">Tab to use</span>
    </div>
  );
}

export function ComposerV508Plugins({ extensions, disabled }: { extensions: ComposerV508Extensions; disabled?: boolean }) {
  return (
    <>
      <ClearedDraftPlugin extensions={extensions} disabled={disabled} />
      <RichPastePlugin extensions={extensions} disabled={disabled} />
      <PromptHistorySearchPlugin extensions={extensions} disabled={disabled} />
      <GhostSuggestionPlugin extensions={extensions} disabled={disabled} />
    </>
  );
}

export { PromptHistorySearchPlugin, isSaveAsTemplateKey } from "@/prompt-editor/PromptHistorySearchPlugin.js";
