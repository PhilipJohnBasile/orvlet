// Goal-resume handler for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only dispatches resumeGoal when the current
// snapshot allows it; no pane state is written.
import { useCallback } from "react";
import type { CommandAck, CommandType, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { logger } from "@/logger.js";

export interface SessionPaneHandleResumeGoalInput {
  snapshotRef: { current: ConversationSnapshot | null };
  sessionId: string | null;
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
    baseRevision?: number,
  ) => Promise<CommandAck>;
}

export function useSessionPaneHandleResumeGoal({
  snapshotRef,
  sessionId,
  dispatchCommand,
}: SessionPaneHandleResumeGoalInput) {
  const handleResumeGoal = useCallback(() => {
    const current = snapshotRef.current;
    if (!sessionId || !current?.availability.resumeGoal.allowed) return;
    void dispatchCommand("resumeGoal", {}, sessionId, current.revision).then((ack) => {
      if (ack.status !== "accepted" && ack.status !== "noop") {
        logger.warn(`[v4-pane] resumeGoal being rejected: ${ack.status} ${ack.reasonCode ?? ""}`);
      }
    });
  }, [dispatchCommand, sessionId]);
  return { handleResumeGoal };
}
