// Return-canceled-queue-item handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only restores a canceled
// queue item to the composer after deleting it; no other pane state
// is written.
import { useCallback } from "react";
import type { Dispatch, SetStateAction } from "react";
import type {
  CommandAck,
  CommandType,
  ConversationSnapshot,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import type { ComposerRestoreRequest } from "@/v4/ConversationComposer.js";
import {
  resolveQueuedComposerRestore,
  shouldRestoreQueuedComposerFromAck,
} from "@/v4/queuedComposerRestore.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";

export interface SessionPaneHandleReturnCanceledQueueItemInput {
  snapshotRef: { current: ConversationSnapshot | null };
  sessionId: string | null;
  workspaceKey: string;
  queueEditOperationRef: {
    current: { queueItemId: string; sessionId: string; workspaceKey: string } | null;
  };
  setQueueEditOperation: Dispatch<
    SetStateAction<{ queueItemId: string; sessionId: string; workspaceKey: string } | null>
  >;
  composerDraftStateRef: { current: { hasContent: boolean; busy: boolean } };
  composerBindingRef: { current: { sessionId: string | null; workspaceKey: string } };
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
    baseRevision?: number,
    baseLogEpoch?: string,
  ) => Promise<CommandAck>;
  intl: IntlInstance;
  clearQueueEditOperation: () => void;
  setComposerRestoreRequest: Dispatch<SetStateAction<ComposerRestoreRequest | null>>;
  nextComposerRestoreRequestIdRef: { current: number };
}

export function useSessionPaneHandleReturnCanceledQueueItem({
  snapshotRef,
  sessionId,
  workspaceKey,
  queueEditOperationRef,
  setQueueEditOperation,
  composerDraftStateRef,
  composerBindingRef,
  dispatchCommand,
  intl,
  clearQueueEditOperation,
  setComposerRestoreRequest,
  nextComposerRestoreRequestIdRef,
}: SessionPaneHandleReturnCanceledQueueItemInput) {
  const handleReturnCanceledQueueItem = useCallback(
    async (queueItemId: string): Promise<void> => {
      const current = snapshotRef.current;
      if (!sessionId || current === null || queueEditOperationRef.current) return;
      if (composerDraftStateRef.current.hasContent || composerDraftStateRef.current.busy) {
        toast(intl.formatMessage({ id: "chat.queue.editDraftConflict" }));
        return;
      }
      const restoreTarget = resolveQueuedComposerRestore(current, queueItemId);
      if (!restoreTarget) {
        logger.warn(
          `[v4-pane] queue Returning the editor over: queue item Not existing or not edited ${queueItemId}`,
        );
        return;
      }
      const operation = { queueItemId, sessionId, workspaceKey };
      queueEditOperationRef.current = operation;
      setQueueEditOperation(operation);
      try {
        const ack = await dispatchCommand(
          "deleteQueueItem",
          { queueItemId },
          sessionId,
          restoreTarget.baseRevision,
        );
        if (!shouldRestoreQueuedComposerFromAck(ack.status)) {
          logger.warn(
            `[v4-pane] queue Returning Editor was rejected: ${ack.status} ${ack.reasonCode ?? ""}`,
          );
          toast(intl.formatMessage({ id: "chat.queue.editRestoreFailed" }));
          clearQueueEditOperation();
          return;
        }
        pendingCommandRegistry.settle(sessionId, restoreTarget.sourceCommandId);
        const currentBinding = composerBindingRef.current;
        if (
          currentBinding.sessionId !== sessionId ||
          currentBinding.workspaceKey !== workspaceKey
        ) {
          // delete ACK When the rise returns pane It may be cut task; The old is direct setText,
          // It will be original session of queue payload Write in new task. Authority removes the reservation, but local recovery must be abandoned.
          logger.warn(
            "[v4-pane] queue Returned Editor has not been recovered: ACK Before Return composer has changed",
            {
              queueItemId,
              sessionId,
              workspaceKey,
            },
          );
          clearQueueEditOperation();
          return;
        }
        if (composerDraftStateRef.current.hasContent || composerDraftStateRef.current.busy) {
          clearQueueEditOperation();
          return;
        }
        setComposerRestoreRequest({
          requestId: nextComposerRestoreRequestIdRef.current++,
          sessionId,
          workspaceKey,
          inputKind: restoreTarget.inputKind,
          text: restoreTarget.text,
          attachments: restoreTarget.attachments,
          config: restoreTarget.config,
        });
      } catch (error) {
        logger.warn("[v4-pane] queue Returning Editor Command Failed", error);
        toast(intl.formatMessage({ id: "chat.queue.editRestoreFailed" }));
        clearQueueEditOperation();
      }
    },
    [clearQueueEditOperation, dispatchCommand, intl, sessionId, workspaceKey],
  );
  return { handleReturnCanceledQueueItem };
}
