// Queue-input settlement for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only settles the current snapshot's queued
// command ids through the pending-command registry; no pane state is
// written.
import { useCallback } from "react";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";

export interface SessionPaneSettleCurrentQueueInputsInput {
  snapshotRef: { current: ConversationSnapshot | null };
}

export function useSessionPaneSettleCurrentQueueInputs({
  snapshotRef,
}: SessionPaneSettleCurrentQueueInputsInput) {
  const settleCurrentQueueInputs = useCallback((targetSessionId: string) => {
    const current = snapshotRef.current;
    if (!current || current.sessionId !== targetSessionId) return;
    for (const item of current.queue.items) {
      pendingCommandRegistry.settle(targetSessionId, item.sourceCommandId);
    }
  }, []);
  return { settleCurrentQueueInputs };
}
