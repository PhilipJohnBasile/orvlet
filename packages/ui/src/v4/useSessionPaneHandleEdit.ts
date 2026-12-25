// Edit handler for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only dispatches the edit-user-query command,
// keeping a copy of later turns first when requested; no pane state is
// written.
import { useCallback } from "react";
import type {
  AttachmentRef,
  CommandAck,
  CommandType,
  ConversationRowTarget,
  ConversationSnapshot,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import type { EditUserQueryOptions } from "@/v4/ConversationRowView.js";
import { resolveLatestForkTarget } from "@/lib/taskQuickActionEvents.js";
import { keepCopyOfLaterTurns } from "./editScope.js";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";

export interface SessionPaneHandleEditInput {
  snapshotRef: { current: ConversationSnapshot | null };
  sessionId: string | null;
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
    baseRevision?: number,
    baseLogEpoch?: string,
  ) => Promise<CommandAck>;
  intl: IntlInstance;
}

export function useSessionPaneHandleEdit({
  snapshotRef,
  sessionId,
  dispatchCommand,
  intl,
}: SessionPaneHandleEditInput) {
  const handleEdit = useCallback(
    async (
      target: ConversationRowTarget,
      newText: string,
      attachments?: readonly AttachmentRef[],
      workspaceMode: "preserve" | "rewind" = "preserve",
      options?: EditUserQueryOptions,
    ) => {
      let current = snapshotRef.current;
      if (!sessionId || current === null) return false;
      if (!newText.trim() && (!attachments || attachments.length === 0)) {
        logger.warn("[v4-pane] edit Over: In line editing content is empty and no attachments");
        return false;
      }
      if (options?.keepCopy) {
        // Editing an earlier prompt removes the later turns: keep them in a fork of the task at its
        // latest answer first (specs/conversation-actions.md). The fork is not opened; no fork, no edit.
        const base = current;
        const kept = await keepCopyOfLaterTurns({
          target: resolveLatestForkTarget(base.rows.window),
          fork: (target) =>
            dispatchCommand("forkAssistant", { target }, sessionId, base.revision, base.logEpoch),
          onFailure: (detail) => {
            logger.warn(
              `[v4-pane] edit stopped: keeping a copy of the later turns failed: ${detail}`,
            );
            toast(intl.formatMessage({ id: "chat.edit.earlier.copyFailed" }), {
              variant: "warning",
            });
          },
        });
        if (!kept) return false;
        current = snapshotRef.current ?? current;
      }
      const ack = await dispatchCommand(
        "editUserQuery",
        {
          target,
          newText,
          workspaceMode,
          // Omitting attachments preserves the canonical original attachments.
          // Explicitly passing [] allows the CLI to distinguish between "user removed all attachments" and "caller left attachments unmodified".
          ...(attachments ? { attachments: [...attachments] } : {}),
        },
        sessionId,
        current.revision,
        current.logEpoch,
      );
      if (ack.status !== "accepted" && ack.status !== "duplicate") {
        logger.warn(`[v4-pane] edit being rejected: ${ack.status} ${ack.reasonCode ?? ""}`);
        return false;
      }
      // fork ACK Only make old protocol decoding compatibility; new edit Never navigate child. blocked Treated by the conflict window.
      return ack;
    },
    [dispatchCommand, intl, sessionId],
  );
  return { handleEdit };
}
