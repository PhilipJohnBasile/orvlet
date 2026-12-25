import { FileClockIcon, PencilIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import type {
  ComposerEditInvalidReason,
  ComposerEditTarget,
  ComposerEditWorkspaceRewind,
} from "./contract.js";

const INVALID_REASON_LABELS: Record<ComposerEditInvalidReason, string> = {
  notLatest: "This message can no longer be edited because the conversation moved on.",
  queueItemRemoved: "This queued message was already sent or removed.",
  editLockLost: "This edit lock expired or changed. Copy your changes before closing.",
};

const REWIND_DISABLED_REASONS: Record<string, string> = {
  noFiles: "This turn has no reversible file changes.",
  reverted: "This turn's file changes are already undone.",
  running: "Wait for the current response to stop first.",
  unavailable: "Workspace file reset is unavailable for this turn.",
};

export interface ComposerEditBarProps {
  target: ComposerEditTarget;
  invalidReason: ComposerEditInvalidReason | null;
  workspaceRewind?: ComposerEditWorkspaceRewind;
  submitting?: boolean;
  onRewindWorkspace?: () => void;
  onCancel: () => void;
}

export function ComposerEditBar({
  target,
  invalidReason,
  workspaceRewind,
  submitting = false,
  onRewindWorkspace,
  onCancel,
}: ComposerEditBarProps) {
  const targetId = target.kind === "userQuery" ? String(target.rowId) : target.queueItemId;
  const label = invalidReason
    ? INVALID_REASON_LABELS[invalidReason]
    : target.kind === "userQuery"
      ? "Editing message"
      : "Editing queued message";
  const showRewind = target.kind === "userQuery" && invalidReason === null && Boolean(onRewindWorkspace);
  const rewindDisabled = submitting || workspaceRewind?.enabled !== true;

  const rewindButton = (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      disabled={rewindDisabled}
      data-testid={`composer-edit-rewind-${targetId}`}
      onClick={onRewindWorkspace}
    >
      <FileClockIcon className="size-3" />
      <span className="text-ui-sm">Reset chat + files</span>
    </Button>
  );

  return (
    <div
      data-testid="composer-edit-bar"
      data-edit-target-kind={target.kind}
      data-edit-target-id={targetId}
      data-edit-state={invalidReason ? "invalid" : "editing"}
      {...(invalidReason ? { "data-edit-invalid-reason": invalidReason } : {})}
      className="flex w-full min-w-0 items-center gap-2 rounded-md bg-surface px-2 py-1"
    >
      <PencilIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden />
      <span role="status" className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle">
        {label}
      </span>
      {showRewind ? (
        <ControlHintTooltip
          title="Reset conversation and files"
          description={
            workspaceRewind?.reason === "available"
              ? undefined
              : REWIND_DISABLED_REASONS[workspaceRewind?.reason ?? "noFiles"] ??
                REWIND_DISABLED_REASONS.unavailable
          }
        >
          {rewindDisabled ? (
            <span className="inline-flex" data-disabled-tooltip-trigger="true">
              {rewindButton}
            </span>
          ) : (
            rewindButton
          )}
        </ControlHintTooltip>
      ) : null}
      <Button
        type="button"
        variant="ghost"
        size="xs"
        disabled={submitting}
        data-testid="composer-edit-cancel"
        onClick={onCancel}
      >
        <span className="text-ui-sm">Cancel</span>
      </Button>
    </div>
  );
}
