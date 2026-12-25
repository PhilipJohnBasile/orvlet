/**
 * Checkpoint tree of the task shown in a session pane (specs/checkpoints.md). The hook answers the
 * "open checkpoints" request for its task, runs restores through the pane's CAS command path and
 * offers Redo after a restore. The runtime re-plans every restore; the UI only reads and asks.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { CheckpointRestoreMode, CommandAck } from "@orvlet/shared/orvlet-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { BranchTreeDialog } from "@/v4/BranchTreeDialog.js";
import type { BranchTreeNode } from "@/v4/branchTreeModel.js";
import { CheckpointTreeDialog } from "@/v4/CheckpointTreeDialog.js";
import { addCheckpointTreeListener } from "@/v4/checkpointTreeRequests.js";
import {
  errorMessage,
  type CheckpointRestoreRequest,
  type FormatMessage,
} from "@/v4/checkpointTreeModel.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";
import type { TrajectoryPoint } from "@/v4/trajectoryRetry.js";
import { requestTrajectoryRetry } from "@/v4/trajectoryRetryEvents.js";
import { readTrajectoryToolRows } from "@/v4/trajectoryStepOutput.js";

export type { CheckpointRestoreRequest } from "@/v4/checkpointTreeModel.js";

interface UseCheckpointTreeOptions {
  /** The pane's task; `null` while no task is shown (the dialog then never opens). */
  sessionId: string | null;
  /** Sends `restoreCheckpoint` with the pane's current revision (CAS). */
  restore: (request: CheckpointRestoreRequest) => Promise<CommandAck>;
  /** Opens the branch diff of this task and another of its fork family. */
  onCompareBranch?: (other: { sessionId: string; title: string }) => void;
  /** The task's title, for the branch tree's root when this task is the root. */
  title?: string;
  /** Switches the pane to another task of the fork family (branch tree explorer). */
  onOpenTask?: (sessionId: string) => void;
  /** Deletes a branch task of the fork family (branch tree explorer, row 2678). */
  onDeleteBranch?: (branch: { sessionId: string; title: string }) => Promise<void>;
  /** Merges a fork back into its parent's message box (row 3207); nothing is sent. */
  onMergeBack?: (branch: BranchTreeNode) => void;
  /** The task's local project, for "Retry from here…" (row 3408); absent when retrying is unavailable. */
  retryWorkspace?: { workspacePath: string; workspaceIdentity?: string };
}

export function useCheckpointTree({
  sessionId,
  restore,
  onCompareBranch,
  title,
  onOpenTask,
  onDeleteBranch,
  onMergeBack,
  retryWorkspace,
}: UseCheckpointTreeOptions): ReactNode {
  const { intl } = useOrvletIntl();
  const format = useCallback<FormatMessage>(
    (id, values) => intl.formatMessage({ id }, values),
    [intl],
  );
  const { checkpoints, checkpointRestorePreview, checkpointFileState, rowsRange } = useV4Conversation();
  const [open, setOpen] = useState(false);
  const [branchTreeOpen, setBranchTreeOpen] = useState(false);
  const [focusId, setFocusId] = useState<string | null>(null);

  useEffect(() => {
    if (!sessionId || !checkpoints) return;
    return addCheckpointTreeListener(sessionId, () => {
      setFocusId(null);
      setOpen(true);
    });
  }, [sessionId, checkpoints]);

  const describeAck = useCallback(
    (ack: CommandAck): { ok: boolean; message: string; restoreId?: string } => {
      const result = ack.result?.type === "restoreCheckpoint" ? ack.result : null;
      if (ack.status === "accepted" && result?.disposition === "restored") {
        return {
          ok: true,
          message: result.response,
          ...(result.restoreId ? { restoreId: result.restoreId } : {}),
        };
      }
      if (ack.status === "accepted" && result?.disposition === "blocked") {
        const reason = result.reason ?? "modeUnavailable";
        return {
          ok: false,
          message: format(`checkpoints.result.blocked.${reason}`, { message: result.response }),
        };
      }
      if (ack.status === "stale") return { ok: false, message: format("checkpoints.result.stale") };
      if (ack.reasonCode === "guard.checkpointRestoreBusy") {
        return { ok: false, message: format("checkpoints.result.blocked.running") };
      }
      return {
        ok: false,
        message: format("checkpoints.result.failed", {
          message: ack.message ?? ack.reasonCode ?? ack.status,
        }),
      };
    },
    [format],
  );

  const redo = useCallback(
    async (restoreId: string, mode: CheckpointRestoreMode) => {
      const checkpointId = `restore:${restoreId}`;
      try {
        const outcome = describeAck(await restore({ checkpointId, mode }));
        if (outcome.ok) {
          toast(outcome.message);
          return;
        }
        // Blocked (external edits, mode no longer available): let the user decide in the dialog.
        toast(outcome.message, { variant: "warning" });
        setFocusId(checkpointId);
        setOpen(true);
      } catch (error) {
        logger.warn("[checkpoints] redo failed", { error: errorMessage(error) });
        toast(format("checkpoints.result.failed", { message: errorMessage(error) }), {
          variant: "warning",
        });
      }
    },
    [describeAck, format, restore],
  );

  const onRestored = useCallback(
    (message: string, restoreId: string | undefined, mode: CheckpointRestoreMode) => {
      setOpen(false);
      toast(
        message,
        restoreId
          ? {
              // Only notice variants render an action button.
              variant: "info",
              actionLabel: format("checkpoints.result.redoToast"),
              onAction: () => void redo(restoreId, mode),
              durationMs: 10_000,
            }
          : undefined,
      );
    },
    [format, redo],
  );

  if (!sessionId || !checkpoints || !checkpointRestorePreview) return null;
  const compare = onCompareBranch
    ? (other: { sessionId: string; title: string }) => {
        setOpen(false);
        onCompareBranch(other);
      }
    : undefined;
  return (
    <>
      {onOpenTask ? (
        <BranchTreeDialog
          open={branchTreeOpen}
          onOpenChange={setBranchTreeOpen}
          sessionId={sessionId}
          title={title ?? ""}
          loadCheckpoints={(id) => checkpoints({ sessionId: id })}
          onOpenTask={onOpenTask}
          {...(compare ? { onCompare: compare } : {})}
          {...(onDeleteBranch ? { onDeleteBranch } : {})}
          {...(onMergeBack ? { onMergeBack: (branch: BranchTreeNode) => { onMergeBack(branch); setBranchTreeOpen(false); } } : {})}
        />
      ) : null}
      <CheckpointTreeDialog
        open={open}
        onOpenChange={setOpen}
        sessionId={sessionId}
        focusId={focusId}
        format={format}
        loadTree={() => checkpoints({ sessionId })}
        loadPreview={(checkpointId) => checkpointRestorePreview({ sessionId, checkpointId })}
        restore={restore}
        describeAck={describeAck}
        onRestored={onRestored}
        {...(compare ? { onCompareBranch: compare } : {})}
        {...(checkpointFileState
          ? { loadFileState: (checkpointId: string) => checkpointFileState({ sessionId, checkpointId }) }
          : {})}
        {...(rowsRange ? { loadToolRows: () => readTrajectoryToolRows(rowsRange, sessionId) } : {})}
        {...(checkpointFileState && retryWorkspace
          ? {
              onRetry: (points: TrajectoryPoint[], point: TrajectoryPoint) => {
                const taken = requestTrajectoryRetry({
                  ...retryWorkspace,
                  sessionId,
                  title: title ?? "",
                  points,
                  pointId: point.id,
                });
                if (taken) setOpen(false);
                else toast("Retrying is not available in this window.", { variant: "warning" });
              },
            }
          : {})}
        {...(onOpenTask
          ? {
              onOpenBranchTree: () => {
                setOpen(false);
                setBranchTreeOpen(true);
              },
            }
          : {})}
      />
    </>
  );
}
