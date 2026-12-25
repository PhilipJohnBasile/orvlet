// Send-queued-now handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only scrolls to the latest
// timeline row and dispatches the send-now command; no pane state is
// written.
import { useCallback } from "react";
import type { CommandAck, CommandType, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { logger } from "@/logger.js";

export interface SessionPaneHandleSendQueuedNowInput {
  snapshotRef: { current: ConversationSnapshot | null };
  sessionId: string | null;
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
    baseRevision?: number,
  ) => Promise<CommandAck>;
  focusTimelineToLatest: () => void;
  sendNowMode: string | undefined;
}

export function useSessionPaneHandleSendQueuedNow({
  snapshotRef,
  sessionId,
  dispatchCommand,
  focusTimelineToLatest,
  sendNowMode,
}: SessionPaneHandleSendQueuedNowInput) {
  const handleSendQueuedNow = useCallback(
    (queueItemId: string) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      // When the user clicks "Send immediately", the visual intent matches a scroll-to-bottom action.
      // Command lifecycle (reserve/stop/promote) remains a CLI decision without leaking scroll state into the protocol.
      focusTimelineToLatest();
      void dispatchCommand(
        "sendQueuedNow",
        {
          queueItemId,
          // Send now: Interrupt or Join (specs/queued-prompts.md).
          ...(sendNowMode === "join" ? { sendNowMode: "join" as const } : {}),
        },
        sessionId,
        current.revision,
      ).then(
        (ack) => {
          if (ack.status !== "accepted" && ack.status !== "noop") {
            logger.warn(
              `[v4-pane] sendQueuedNow being rejected: ${ack.status} ${ack.reasonCode ?? ""}`,
            );
          }
        },
      );
    },
    [dispatchCommand, focusTimelineToLatest, sessionId, sendNowMode],
  );
  return { handleSendQueuedNow };
}
