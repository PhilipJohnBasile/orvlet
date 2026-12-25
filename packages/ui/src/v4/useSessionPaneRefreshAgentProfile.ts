// Agent-profile refresh for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only dispatches refreshAgentProfile; no pane
// state is written.
import { useCallback } from "react";
import type { CommandAck, CommandType } from "@orvlet/shared/orvlet-protocol-v4";

export interface SessionPaneRefreshAgentProfileInput {
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string | null,
  ) => Promise<CommandAck>;
  sessionId: string | null;
}

export function useSessionPaneRefreshAgentProfile({
  dispatchCommand,
  sessionId,
}: SessionPaneRefreshAgentProfileInput) {
  // Row 2585: a saved edit of the task's profile reaches its next turn and its chips (specs/agent-profiles.md).
  const refreshAgentProfile = useCallback(
    () => dispatchCommand("refreshAgentProfile", {}, sessionId),
    [dispatchCommand, sessionId],
  );
  return { refreshAgentProfile };
}
