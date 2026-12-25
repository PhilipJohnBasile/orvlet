import { LockOpenIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";

export interface QueueRowLockBadgeProps {
  queueItemId: string;
  isEditing: boolean;
  editLocked: boolean;
  lockOwner: "none" | "self" | "other";
}

export function QueueRowLockBadge({
  queueItemId,
  isEditing,
  editLocked,
  lockOwner,
}: QueueRowLockBadgeProps) {
  if (isEditing) {
    return (
      <span
        data-testid={`queue-item-editing-badge-${queueItemId}`}
        className="shrink-0 rounded-sm bg-accent px-1.5 py-0.5 text-ui-xs text-foreground-subtle"
      >
        Editing
      </span>
    );
  }
  if (!editLocked) return null;
  return (
    <span
      data-testid={`queue-item-locked-badge-${queueItemId}`}
      className="shrink-0 rounded-sm bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtlest"
    >
      {lockOwner === "other" ? "Locked in another window" : "Locked"}
    </span>
  );
}

export interface QueueRowUnlockButtonProps {
  queueItemId: string;
  onUnlock: (queueItemId: string) => void;
}

export function QueueRowUnlockButton({ queueItemId, onUnlock }: QueueRowUnlockButtonProps) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      data-testid={`queue-item-unlock-${queueItemId}`}
      data-queue-item-id={queueItemId}
      aria-label="Unlock queued message"
      onClick={(event) => {
        event.stopPropagation();
        onUnlock(queueItemId);
      }}
    >
      <LockOpenIcon className="size-3" />
      <span className="text-ui-sm">Unlock</span>
    </Button>
  );
}
