// Right-click paste (specs/tui.md, "Transcript search, copy on select and paste"): reads clipboard
// text through the CLI-provided reader and inserts it at the prompt editor's cursor.
import React from "react";
import type { PromptInputEditor } from "./app-input-pane.js";
import type { TuiReadClipboardText } from "./types.js";

type ClipboardTextOwner = {
  editorRef: React.MutableRefObject<PromptInputEditor | null>;
  editor: PromptInputEditor | null;
  reader?: TuiReadClipboardText;
};

export function useClipboardTextPaste(input: {
  readClipboardText?: TuiReadClipboardText;
  editorRef: React.MutableRefObject<PromptInputEditor | null>;
  setDraftValue: (value: string) => void;
  setStatus: (status: string) => void;
}): () => void {
  const { readClipboardText, editorRef, setDraftValue, setStatus } = input;
  const ownerRef = React.useRef<ClipboardTextOwner | null>(null);
  const pendingRef = React.useRef<{ owner: ClipboardTextOwner } | null>(null);
  const callbacksRef = React.useRef({ setDraftValue, setStatus });
  React.useLayoutEffect(() => {
    callbacksRef.current = { setDraftValue, setStatus };
    const owner = ownerRef.current;
    if (owner?.editorRef === editorRef && owner.reader === readClipboardText && owner.editor === editorRef.current) return;
    // The old boolean let an obsolete read target a replacement editor and block its next click.
    ownerRef.current = { editorRef, editor: editorRef.current, reader: readClipboardText };
    pendingRef.current = null;
  });
  React.useLayoutEffect(() => () => {
    ownerRef.current = null;
    pendingRef.current = null;
  }, []);
  return React.useCallback(() => {
    let owner = ownerRef.current;
    if (!owner || owner.editorRef !== editorRef || owner.reader !== readClipboardText) return;
    // A ref can change between commits; the next click admits that live editor immediately.
    if (owner.editor !== editorRef.current) {
      owner = { ...owner, editor: editorRef.current };
      ownerRef.current = owner;
      pendingRef.current = null;
    }
    if (!readClipboardText) {
      callbacksRef.current.setStatus("Pasting from the clipboard is not available here.");
      return;
    }
    const editor = owner.editor;
    if (!editor || pendingRef.current?.owner === owner) return;
    const request = { owner };
    pendingRef.current = request;
    const isCurrent = () => ownerRef.current === request.owner && pendingRef.current === request && editorRef.current === editor;
    void (async () => {
      try {
        const text = await readClipboardText();
        if (!isCurrent()) return;
        if (!text) {
          callbacksRef.current.setStatus("The clipboard has no text.");
          return;
        }
        editor.insertText(text);
        if (!isCurrent()) return;
        callbacksRef.current.setDraftValue(editor.plainText);
        if (!isCurrent()) return;
        editor.focus();
        if (isCurrent()) callbacksRef.current.setStatus(`Pasted ${[...text].length} characters.`);
      } catch (error: unknown) {
        if (isCurrent()) callbacksRef.current.setStatus(`Could not paste: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (pendingRef.current === request) pendingRef.current = null;
      }
    })();
  }, [editorRef, readClipboardText]);
}
