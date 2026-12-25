// Switch-task-agent handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only dispatches the
// switchAgent command; no pane state is written.
import { useCallback } from "react";
import type { CommandAck, CommandType } from "@orvlet/shared/orvlet-protocol-v4";

export interface SessionPaneSwitchTaskAgentInput {
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
    baseRevision?: number,
    baseLogEpoch?: string,
  ) => Promise<CommandAck>;
  sessionId: string | null;
}

export function useSessionPaneSwitchTaskAgent({
  dispatchCommand,
  sessionId,
}: SessionPaneSwitchTaskAgentInput) {
  const switchTaskAgent = useCallback(
    async (externalAgent: { id: string; worktree: boolean } | null) => {
      if (!sessionId) return;
      const ack = await dispatchCommand("switchAgent", { externalAgent }, sessionId);
      if (ack.status !== "accepted" && ack.status !== "noop" && ack.status !== "duplicate") {
        throw new Error(ack.message ?? `Could not switch agents: ${ack.reasonCode ?? ack.status}`);
      }
    },
    [dispatchCommand, sessionId],
  );
  return { switchTaskAgent };
}
