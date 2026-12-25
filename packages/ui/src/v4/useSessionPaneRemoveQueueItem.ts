// Remove-queue-item handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only deletes the queue item
// and settles its source command; no pane state is written.
import { useCallback } from "react";
import type { CommandAck, CommandType, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { logger } from "@/logger.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";

export interface SessionPaneRemoveQueueItemInput {
  snapshotRef: { current: ConversationSnapshot | null };
  sessionId: string | null;
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
    baseRevision?: number,
  ) => Promise<CommandAck>;
}

export function useSessionPaneRemoveQueueItem({
  snapshotRef,
  sessionId,
  dispatchCommand,
}: SessionPaneRemoveQueueItemInput) {
  const removeQueueItem = useCallback(
    (queueItemId: string) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      const sourceCommandId = current.queue.items.find(
        (item) => item.queueItemId === queueItemId,
      )?.sourceCommandId;
      void dispatchCommand("deleteQueueItem", { queueItemId }, sessionId, current.revision).then(
        (ack) => {
          if (ack.status !== "accepted" && ack.status !== "noop") {
            logger.warn(
              `[v4-pane] deleteQueueItem being rejected: ${ack.status} ${ack.reasonCode ?? ""}`,
            );
            return;
          }
          if (sourceCommandId) pendingCommandRegistry.settle(sessionId, sourceCommandId);
        },
      );
    },
    [dispatchCommand, sessionId],
  );
  return { removeQueueItem };
}
