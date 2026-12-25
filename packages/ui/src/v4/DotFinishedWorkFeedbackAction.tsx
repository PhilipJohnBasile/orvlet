import { useState, type FormEvent } from "react";
import { LightbulbIcon } from "lucide-react";
import {
  DOT_ITEM_MAX_LENGTH,
  DOT_MAIN_AGENT_PROFILE_ID,
  DOT_RESEARCH_AGENT_PROFILE_ID,
} from "@orvlet/shared";
import { MessageAction } from "@/components/ai-elements/message.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";

export function canTeachDotFromTurn(input: {
  profileId?: string;
  turnRunning: boolean;
  assistantMessageId?: string;
}): boolean {
  return (
    !input.turnRunning &&
    Boolean(input.assistantMessageId) &&
    (input.profileId === DOT_MAIN_AGENT_PROFILE_ID || input.profileId === DOT_RESEARCH_AGENT_PROFILE_ID)
  );
}

/** Saves user-authored feedback on a completed Bot response as a future preference. */
export function DotFinishedWorkFeedbackAction({
  profileId,
  turnRunning,
  assistantMessageId,
  onSave,
}: {
  profileId?: string;
  turnRunning: boolean;
  assistantMessageId?: string;
  onSave: (text: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const close = (nextOpen: boolean) => {
    if (saving) return;
    setOpen(nextOpen);
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const preference = text.trim();
    if (!preference || saving) return;

    setSaving(true);
    try {
      await onSave(preference);
      setText("");
      setError(null);
      setSaved(true);
      setOpen(false);
    } catch {
      // Keep the user-authored draft available for retry. Never log preference text or transcripts.
      setError("Could not save the Bot preference. Try again.");
    } finally {
      setSaving(false);
    }
  };

  if (!canTeachDotFromTurn({ profileId, turnRunning, assistantMessageId })) return null;

  return (
    <>
      <MessageAction
        aria-label="Teach your Bot"
        label="Teach your Bot"
        data-testid="dot-finished-work-feedback-open"
        onClick={() => {
          setError(null);
          setOpen(true);
        }}
      >
        <LightbulbIcon className="size-3.5" />
      </MessageAction>
      {saved ? (
        <span className="text-ui-sm text-success" role="status" data-testid="dot-finished-work-feedback-saved">
          Preference saved
        </span>
      ) : null}
      <Dialog open={open} onOpenChange={close}>
        <DialogContent className="max-w-md" data-testid="dot-finished-work-feedback-dialog">
          <DialogHeader>
            <DialogTitle>Teach your Bot</DialogTitle>
            <DialogDescription>
              What should your Bot repeat or change the next time it works? Your note becomes a standing preference for future runs that use the same Bot settings.
            </DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={(event) => void submit(event)}>
            <Textarea
              autoFocus
              value={text}
              maxLength={DOT_ITEM_MAX_LENGTH}
              rows={3}
              aria-label="Preference for future Bot work"
              data-testid="dot-finished-work-feedback-input"
              placeholder="For example: include a short summary before the detailed steps"
              onChange={(event) => {
                setText(event.target.value);
                setSaved(false);
              }}
            />
            {error ? (
              <p className="text-ui-sm text-warning" role="alert" data-testid="dot-finished-work-feedback-error">
                {error}
              </p>
            ) : null}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={saving}
                data-testid="dot-finished-work-feedback-cancel"
                onClick={() => close(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={saving || !text.trim()}
                data-testid="dot-finished-work-feedback-save"
              >
                {saving ? "Saving…" : "Save preference"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
