/**
 * Insert Clip… in the file editor's toolbar (specs/terminal-workbench.md, "Clips"): the clip
 * replaces the selection as one undoable change of the unsaved draft.
 */
import { ScissorsIcon } from "lucide-react";
import { forwardRef, useImperativeHandle, useState, type RefObject } from "react";
import { Button } from "@/components/ui/button.js";
import { TerminalClipsDialog } from "@/terminal/TerminalClipsDialog.js";
import { useTerminalWorkbenchService } from "@/terminal/useTerminalWorkbench.js";
import type { CodeEditorHandle } from "./CodeEditorView.js";

export interface EditorClipsHandle {
  open(): void;
}

export const EditorClipsAction = forwardRef<
  EditorClipsHandle,
  {
    editorRef: RefObject<CodeEditorHandle | null>;
    className?: string;
  }
>(function EditorClipsAction({ editorRef, className }, ref) {
  const service = useTerminalWorkbenchService();
  const [open, setOpen] = useState(false);
  useImperativeHandle(ref, () => ({
    open: () => {
      if (service) setOpen(true);
    },
  }));
  if (!service) return null;
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className={className}
        onClick={() => setOpen(true)}
        title="Insert a clip at the selection"
        data-testid="file-editor-insert-clip"
      >
        <ScissorsIcon />
        Insert clip
      </Button>
      {open ? (
        <TerminalClipsDialog
          open
          onOpenChange={setOpen}
          destination={{
            kind: "editor",
            insert: (text) => {
              const editor = editorRef.current;
              if (!editor) return false;
              const selection = editor.getSelection();
              const replaced = editor.replaceRange(selection.start, selection.end, text);
              return replaced;
            },
            focus: () => editorRef.current?.focus(),
          }}
        />
      ) : null}
    </>
  );
});
