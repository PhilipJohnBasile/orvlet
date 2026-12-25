/**
 * Share a read-only link (specs/task-share-read-only-link-row3152.md): explicit consent, the exact
 * local URL while it is on, and Stop sharing. Nothing listens until Create link; the link is never
 * uploaded, persisted, published or sent anywhere by this dialog.
 */
import { CopyIcon } from "lucide-react";
import { useEffect, useState } from "react";
import type { TaskShareView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";

export interface ReadOnlyTaskShareDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  taskTitle: string;
  share: TaskShareView | null;
  busy: boolean;
  error: string | null;
  onCreate: () => void;
  onStop: () => void;
  onCopy: (url: string) => void;
}

export function ReadOnlyTaskShareDialog(props: ReadOnlyTaskShareDialogProps) {
  const { open, onOpenChange, taskTitle, share, busy, error } = props;
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!open) setCopied(false);
  }, [open]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" data-testid="read-only-share-dialog">
        <DialogHeader>
          <DialogTitle>Share a read-only link</DialogTitle>
          <DialogDescription>
            Anyone with this link can read “{taskTitle}” and its allowed attachments while sharing
            is on. Nothing is uploaded to a hosted service, and the link works only from this Mac.
            Stop sharing to revoke it.
          </DialogDescription>
        </DialogHeader>
        {error ? (
          <p
            className="text-ui-sm text-destructive"
            role="alert"
            data-testid="read-only-share-error"
          >
            {error}
          </p>
        ) : null}
        {share ? (
          <div className="space-y-2">
            <label
              className="text-ui-xs font-medium text-foreground-subtle"
              htmlFor="read-only-share-url"
            >
              Link
            </label>
            <input
              id="read-only-share-url"
              data-testid="read-only-share-url"
              readOnly
              value={share.url}
              onFocus={(event) => event.currentTarget.select()}
              className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-ui-xs"
            />
            <p className="text-ui-xs text-foreground-subtlest">
              This link is a capability: anyone who has it can read the task until you stop sharing.
              It ends when this task's window closes or Orvlet quits.
            </p>
          </div>
        ) : (
          <p className="text-ui-sm text-foreground-subtle">
            A local address on this Mac will serve the transcript and attachments as read-only text.
            No command, approval or question can be answered from it.
          </p>
        )}
        <DialogFooter>
          {share ? (
            <>
              <Button
                type="button"
                variant="outline"
                data-testid="read-only-share-copy"
                onClick={() => {
                  props.onCopy(share.url);
                  setCopied(true);
                  toast("Link copied.");
                }}
              >
                <CopyIcon className="size-3.5" /> {copied ? "Copied" : "Copy link"}
              </Button>
              <Button
                type="button"
                variant="destructive"
                data-testid="read-only-share-stop"
                disabled={busy}
                onClick={props.onStop}
              >
                Stop sharing
              </Button>
            </>
          ) : (
            <Button
              type="button"
              data-testid="read-only-share-create"
              disabled={busy}
              onClick={props.onCreate}
            >
              {busy ? "Starting…" : "Create link"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
