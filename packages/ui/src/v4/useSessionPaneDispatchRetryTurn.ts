// Retry-turn dispatch for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only dispatches the retryTurn command with
// CAS rebase; no pane state is written.
import { useCallback } from "react";
import type {
  CommandAck,
  CommandType,
  ConversationRowTarget,
  ConversationSnapshot,
} from "@orvlet/shared/orvlet-protocol-v4";
import { dispatchRetryTurnWithRebase } from "@/v4/regenerateTurn.js";

export interface SessionPaneDispatchRetryTurnInput {
  snapshotRef: { current: ConversationSnapshot | null };
  sessionId: string | null;
  dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string,
    baseRevision?: number,
    baseLogEpoch?: string,
  ) => Promise<CommandAck>;
}

export function useSessionPaneDispatchRetryTurn({
  snapshotRef,
  sessionId,
  dispatchCommand,
}: SessionPaneDispatchRetryTurnInput) {
  const dispatchRetryTurn = useCallback(
    async (target: ConversationRowTarget, followsFileRewind = false): Promise<CommandAck> => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) {
        throw new Error("retryTurn missing the current session projected");
      }
      // retryTurn is a CAS command: baseRevision is the current projection revision (rebased once
      // right after the user's own file undo, which the projection may not show yet).
      return dispatchRetryTurnWithRebase(
        (baseRevision) =>
          dispatchCommand("retryTurn", { target }, sessionId, baseRevision, current.logEpoch),
        current.revision,
        followsFileRewind,
      );
    },
    [dispatchCommand, sessionId],
  );
  return { dispatchRetryTurn };
}
