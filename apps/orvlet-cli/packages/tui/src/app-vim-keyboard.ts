// The keyboard side of Vim mode and the toggleVim key (specs/tui.md, "Keymap and Vim mode"): applies
// the Vim state machine (app-vim.ts) to the prompt editor. The editor's text is changed first and the
// controlled draft second, so the input pane does not move the cursor to the end.
import type { KeyEvent } from "@mbears/opentui-core";
import type React from "react";
import type { PromptInputEditor } from "./app-input-pane.js";
import { DEFAULT_TUI_KEYMAP, keyMatchesAction, type TuiKeymap } from "./app-keymap.js";
import type { TuiPreferencesController } from "./app-preferences-controller.js";
import { tuiVimHandleKey, type TuiVimState } from "./app-vim.js";

export { keyMatchesAction } from "./app-keymap.js";

/** What the keyboard hook takes for the keymap and Vim mode (specs/tui.md). */
export interface TuiPreferenceKeyOptions {
  preferences?: TuiPreferencesController;
  /** The prompt editor Vim mode edits. */
  editorRef?: React.MutableRefObject<PromptInputEditor | null>;
}

export function keymapOf(preferences: TuiPreferencesController | undefined): TuiKeymap {
  return preferences?.preferences.keymap ?? DEFAULT_TUI_KEYMAP;
}

export interface TuiVimKeyDeps {
  editorRef?: React.MutableRefObject<PromptInputEditor | null>;
  draftValue: string;
  setDraftValue: (value: string) => void;
  submitValue: (value: string) => Promise<void> | void;
  recallPreviousInput: () => Promise<void> | void;
  recallNextInput: () => Promise<void> | void;
  setStatus: (status: string) => void;
}

/** True when the key was the toggleVim key or Vim mode used it. */
export function handleTuiPreferenceKey(
  key: KeyEvent,
  prefs: Pick<TuiPreferencesController, "preferences" | "vimRef" | "setVim" | "toggleVim">,
  deps: TuiVimKeyDeps,
): boolean {
  if (keyMatchesAction(prefs.preferences.keymap, "toggleVim", key)) {
    deps.setStatus(prefs.toggleVim() ? "Vim mode on for this session." : "Vim mode off for this session.");
    return true;
  }
  if (!prefs.preferences.vimMode) return false;
  return applyTuiVimKey({
    key,
    vim: prefs.vimRef.current,
    setVim: prefs.setVim,
    editor: deps.editorRef?.current ?? null,
    draftValue: deps.draftValue,
    setDraftValue: deps.setDraftValue,
    submitValue: (value) => void deps.submitValue(value),
    recallPreviousInput: () => void deps.recallPreviousInput(),
    recallNextInput: () => void deps.recallNextInput(),
    setStatus: deps.setStatus,
  });
}

export function applyTuiVimKey(input: {
  key: KeyEvent;
  vim: TuiVimState;
  setVim: (state: TuiVimState) => void;
  editor: PromptInputEditor | null;
  draftValue: string;
  setDraftValue: (value: string) => void;
  submitValue: (value: string) => void;
  recallPreviousInput: () => void;
  recallNextInput: () => void;
  setStatus?: (status: string) => void;
}): boolean {
  const text = input.editor?.plainText ?? input.draftValue;
  const cursor = input.editor?.cursorOffset ?? text.length;
  const result = tuiVimHandleKey(input.vim, { text, cursor }, input.key);
  if (result.state !== input.vim) input.setVim(result.state);
  if (result.message) input.setStatus?.(result.message);
  if (!result.consumed) return false;
  if (result.action === "submit") {
    input.submitValue(text);
    return true;
  }
  if (result.action === "historyPrevious") {
    input.recallPreviousInput();
    return true;
  }
  if (result.action === "historyNext") {
    input.recallNextInput();
    return true;
  }
  if (input.editor) {
    if (result.text !== text) input.editor.setText(result.text);
    input.editor.cursorOffset = result.cursor;
  }
  if (result.text !== text) input.setDraftValue(result.text);
  return true;
}
