// Interruption-command handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The hook owns the pending state and only
// dispatches resume/discard for the current interruption anchor.
import { useCallback, useState } from "react";
import type { CommandAck, CommandType, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";

export interface SessionPaneHandleInterruptionCommandInput {
  snapshotRef: { current: ConversationSnapshot | null };
  sessionId: string | null;
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
  ) => Promise<CommandAck>;
  intl: IntlInstance;
}

export function useSessionPaneHandleInterruptionCommand({
  snapshotRef,
  sessionId,
  dispatchCommand,
  intl,
}: SessionPaneHandleInterruptionCommandInput) {
  // Interrupted turns (specs/interrupted-turns.md): the anchor is the compare-and-set key.
  const [interruptionCommandPending, setInterruptionCommandPending] = useState(false);
  const handleInterruptionCommand = useCallback(
    (type: "resumeInterruptedTurn" | "discardInterruptedTurn") => {
      const anchorMessageId = snapshotRef.current?.interruption?.anchorMessageId;
      if (!sessionId || !anchorMessageId) return;
      setInterruptionCommandPending(true);
      void dispatchCommand(type, { anchorMessageId }, sessionId)
        .then((ack) => {
          if (ack.status === "accepted" || ack.status === "noop") return;
          logger.warn(`[v4-pane] ${type} rejected: ${ack.status} ${ack.reasonCode ?? ""}`);
          toast(ack.message ?? intl.formatMessage({ id: "interruptedTurn.failed" }), {
            variant: "warning",
          });
        })
        .catch((error: unknown) => {
          logger.warn(`[v4-pane] ${type} failed: ${String(error)}`);
          toast(intl.formatMessage({ id: "interruptedTurn.failed" }), { variant: "warning" });
        })
        .finally(() => setInterruptionCommandPending(false));
    },
    [dispatchCommand, intl, sessionId],
  );
  return { handleInterruptionCommand, interruptionCommandPending, setInterruptionCommandPending };
}
