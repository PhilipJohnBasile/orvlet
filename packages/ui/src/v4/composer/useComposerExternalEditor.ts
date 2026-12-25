/**
 * Composer ⌃G: edit the draft in the user's external editor (specs/external-editor.md). The editor
 * runs in Main; the draft is read-only while it is open and is replaced only if it did not change
 * in Orvlet meanwhile.
 */
import { useCallback, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject } from "react";
import type { IPlatformService } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import type { LexicalChatInputHandle } from "@/LexicalChatInput.js";
import { readLastSelectedEditorId } from "@/lib/editorPreference.js";
import { logger } from "@/logger.js";
import { matchesShortcutBinding } from "@/shortcuts/bindings.js";

export interface ComposerExternalEditorState {
  /** Label of the editor while a session is open, else null. */
  editingIn: string | null;
  handleKeyDownCapture: (event: ReactKeyboardEvent<HTMLDivElement>) => boolean;
}

export function isComposerExternalEditorEvent(
  event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  bindings: readonly string[] | undefined,
): boolean {
  return (bindings ?? []).some((binding) => matchesShortcutBinding(event, binding));
}

export function useComposerExternalEditor(params: {
  platform: Pick<IPlatformService, "editTextInExternalEditor"> | null | undefined;
  inputApiRef: MutableRefObject<LexicalChatInputHandle | null>;
  bindings: readonly string[] | undefined;
  disabled?: boolean;
}): ComposerExternalEditorState {
  const { platform, inputApiRef, bindings, disabled } = params;
  const [editingIn, setEditingIn] = useState<string | null>(null);
  const activeRef = useRef(false);

  const open = useCallback(async () => {
    const api = inputApiRef.current;
    const edit = platform?.editTextInExternalEditor;
    if (!api || !edit || activeRef.current) return;
    activeRef.current = true;
    const original = api.getMarkdown();
    const lexical = api.getLexicalEditor?.();
    const wasEditable = lexical?.isEditable() ?? true;
    setEditingIn("your editor");
    lexical?.setEditable(false);
    try {
      const result = await edit({ text: original, preferredEditorId: readLastSelectedEditorId() });
      lexical?.setEditable(wasEditable);
      switch (result.status) {
        case "edited": {
          if (api.getMarkdown() !== original) {
            // The draft changed in Orvlet meanwhile: keep it, hand the editor's text to the clipboard.
            await navigator.clipboard.writeText(result.text).catch(() => undefined);
            toast("The draft changed while the editor was open. The editor's text was copied to the clipboard.");
            break;
          }
          api.setText(result.text);
          api.focus();
          break;
        }
        case "unchanged":
          api.focus();
          break;
        case "no-editor":
          toast(result.hint);
          break;
        case "busy":
          toast("The editor is already open.");
          break;
        case "failed":
          toast(result.message);
          break;
      }
    } catch (error) {
      lexical?.setEditable(wasEditable);
      logger.warn("[Composer] external editor failed", error);
      toast("The external editor could not be opened.");
    } finally {
      activeRef.current = false;
      setEditingIn(null);
    }
  }, [inputApiRef, platform]);

  const handleKeyDownCapture = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>): boolean => {
      if (event.nativeEvent.isComposing || event.repeat || disabled) return false;
      if (!isComposerExternalEditorEvent(event, bindings)) return false;
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.closest('[contenteditable="true"]')) return false;
      event.preventDefault();
      event.stopPropagation();
      if (!platform?.editTextInExternalEditor) {
        toast("The external editor is available in the desktop app.");
        return true;
      }
      void open();
      return true;
    },
    [bindings, disabled, open, platform],
  );

  return { editingIn, handleKeyDownCapture };
}
