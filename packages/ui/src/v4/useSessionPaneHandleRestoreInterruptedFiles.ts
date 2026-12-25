// Restore-interrupted-files handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only dispatches the restore
// for the current interruption anchor; the pending state is owned by
// the interruption-command hook.
import { useCallback } from "react";
import type { CommandAck, CommandType, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";

export interface SessionPaneHandleRestoreInterruptedFilesInput {
  snapshotRef: { current: ConversationSnapshot | null };
  sessionId: string | null;
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
  ) => Promise<CommandAck>;
  intl: IntlInstance;
  setInterruptionCommandPending: (value: boolean) => void;
}

export function useSessionPaneHandleRestoreInterruptedFiles({
  snapshotRef,
  sessionId,
  dispatchCommand,
  intl,
  setInterruptionCommandPending,
}: SessionPaneHandleRestoreInterruptedFilesInput) {
  const handleRestoreInterruptedFiles = useCallback(
    (target: "turnStart" | "undo") => {
      const anchorMessageId = snapshotRef.current?.interruption?.anchorMessageId;
      if (!sessionId || !anchorMessageId) return;
      setInterruptionCommandPending(true);
      void dispatchCommand("restoreInterruptedFiles", { anchorMessageId, target }, sessionId)
        .then((ack) => {
          if (ack.status === "accepted" || ack.status === "noop") return;
          logger.warn(
            `[v4-pane] restoreInterruptedFiles rejected: ${ack.status} ${ack.reasonCode ?? ""}`,
          );
          toast(ack.message ?? intl.formatMessage({ id: "interruptedTurn.failed" }), {
            variant: "warning",
          });
        })
        .catch((error: unknown) => {
          logger.warn(`[v4-pane] restoreInterruptedFiles failed: ${String(error)}`);
          toast(intl.formatMessage({ id: "interruptedTurn.failed" }), { variant: "warning" });
        })
        .finally(() => setInterruptionCommandPending(false));
    },
    [dispatchCommand, intl, sessionId],
  );
  return { handleRestoreInterruptedFiles };
}
