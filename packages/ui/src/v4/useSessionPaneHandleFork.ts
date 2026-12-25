// Fork handler for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only dispatches the fork command; no pane
// state is written.
import { useCallback } from "react";
import type {
  CommandAck,
  CommandType,
  ConversationRowTarget,
  ConversationSnapshot,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";

export interface SessionPaneHandleForkInput {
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
  onSessionCreated?: (sessionId: string) => void;
}

export function useSessionPaneHandleFork({
  snapshotRef,
  sessionId,
  dispatchCommand,
  intl,
  onSessionCreated,
}: SessionPaneHandleForkInput) {
  const handleFork = useCallback(
    (target: ConversationRowTarget) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      // forkAssistant is CAS The order: baseRevision Take the current projection revision.
      void dispatchCommand(
        "forkAssistant",
        { target },
        sessionId,
        current.revision,
        current.logEpoch,
      ).then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "duplicate") {
          logger.warn(`[v4-pane] fork being rejected: ${ack.status} ${ack.reasonCode ?? ""}`);
          // specs/temporary-chat.md, "Forks": privacy wins, so the refusal is said, not only logged.
          if (ack.reasonCode === "guard.forkTemporaryChat") {
            toast(intl.formatMessage({ id: "chat.fork.temporaryChat" }), { variant: "warning" });
          }
          return;
        }
        if (ack.result?.type === "forkAssistant") {
          // Cut to place child session (Select the path with the new session.
          onSessionCreated?.(ack.result.sessionId);
        }
      });
    },
    [dispatchCommand, intl, onSessionCreated, sessionId],
  );
  return { handleFork };
}
