// Edit a finished assistant message (specs/assistant-message-edit.md): change its answer text and, when
// it has one, its thinking text. The save goes through the `editAssistantMessage` command; the edited
// text is what later model requests carry.
import { useCallback, useState } from "react";
import { tasteSignalsFromMessageEdit } from "@orvlet/shared";
import { useRecordTasteSignal } from "@/taste/useTasteSignals.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";

export interface AssistantMessageEdit {
  text?: string;
  reasoning?: string;
}

export type AssistantMessageEditHandler = (
  target: { rowId: number; entityId: string },
  edit: AssistantMessageEdit,
) => Promise<{ ok: true } | { ok: false; message: string }>;

export function AssistantMessageEditDialog({
  target,
  initialText,
  initialReasoning,
  open,
  onOpenChange,
  onSave,
}: {
  target: { rowId: number; entityId: string };
  initialText: string;
  /** The message's thinking text; absent when the message has none. */
  initialReasoning: string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: AssistantMessageEditHandler;
}) {
  const [text, setText] = useState(initialText);
  const [reasoning, setReasoning] = useState(initialReasoning ?? "");
  const recordTasteSignal = useRecordTasteSignal();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasReasoning = initialReasoning !== undefined;
  const textChanged = text !== initialText;
  const reasoningChanged = hasReasoning && reasoning !== initialReasoning;
  const empty = text.trim().length === 0 || (hasReasoning && reasoning.trim().length === 0);
  const save = useCallback(() => {
    setSaving(true);
    setError(null);
    void onSave(target, {
      ...(textChanged ? { text } : {}),
      ...(reasoningChanged ? { reasoning } : {}),
    }).then(
      (result) => {
        setSaving(false);
        if (result.ok) {
          // Row 3091 (specs/taste-profile.md): code the user changed in the answer is an edit signal. Counts only.
          if (textChanged) for (const signal of tasteSignalsFromMessageEdit(initialText, text)) recordTasteSignal(signal);
          toast("Message edited. Later replies use the new text.");
          onOpenChange(false);
        } else {
          setError(result.message);
        }
      },
      (failure: unknown) => {
        setSaving(false);
        logger.warn("[AssistantMessageEdit] save failed", {
          error: failure instanceof Error ? failure.message : String(failure),
        });
        setError("The message could not be edited.");
      },
    );
  }, [initialText, onOpenChange, onSave, reasoning, reasoningChanged, recordTasteSignal, target, text, textChanged]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="assistant-edit-dialog">
        <DialogHeader>
          <DialogTitle>Edit this message</DialogTitle>
          <DialogDescription>
            The edited text replaces the stored message. Later replies in this task read the edited
            {hasReasoning ? " thinking and answer." : " answer."}
          </DialogDescription>
        </DialogHeader>
        {hasReasoning ? (
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Thinking
            <Textarea
              value={reasoning}
              onChange={(event) => setReasoning(event.target.value)}
              data-testid="assistant-edit-reasoning"
              className="max-h-60 min-h-20 overflow-auto"
            />
          </label>
        ) : null}
        <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          Answer
          <Textarea
            value={text}
            onChange={(event) => setText(event.target.value)}
            data-testid="assistant-edit-text"
            className="max-h-72 min-h-24 overflow-auto"
          />
        </label>
        {error ? (
          <p role="alert" className="text-ui-sm text-destructive" data-testid="assistant-edit-error">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={saving || empty || (!textChanged && !reasoningChanged)}
            onClick={save}
            data-testid="assistant-edit-save"
          >
            Save
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
