// Voice interaction resolver for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only dispatches the
// resolveInteraction command; no pane state is written.
import { useCallback } from "react";
import type { CommandAck, CommandType } from "@orvlet/shared/orvlet-protocol-v4";

export interface SessionPaneResolveInteractionByVoiceInput {
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
    baseRevision?: number,
    baseLogEpoch?: string,
  ) => Promise<CommandAck>;
  sessionId: string | null;
}

export function useSessionPaneResolveInteractionByVoice({
  dispatchCommand,
  sessionId,
}: SessionPaneResolveInteractionByVoiceInput) {
  const resolveInteractionByVoice = useCallback(
    async (interactionId: string, optionId: string): Promise<boolean> => {
      if (!sessionId) return false;
      const ack = await dispatchCommand(
        "resolveInteraction",
        { interactionId, answer: { optionId } },
        sessionId,
      );
      return ack.status === "accepted";
    },
    [dispatchCommand, sessionId],
  );
  return { resolveInteractionByVoice };
}
