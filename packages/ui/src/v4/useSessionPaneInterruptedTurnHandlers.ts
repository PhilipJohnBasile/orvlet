// Resume/discard interrupted-turn handlers for SessionPane (extracted
// from SessionPane.tsx, row 3494). Both callbacks only forward the
// interruption command; no pane state is written.
import { useCallback } from "react";

export interface SessionPaneInterruptedTurnHandlersInput {
  handleInterruptionCommand: (type: "resumeInterruptedTurn" | "discardInterruptedTurn") => void;
}

export function useSessionPaneInterruptedTurnHandlers({
  handleInterruptionCommand,
}: SessionPaneInterruptedTurnHandlersInput) {
  const handleResumeInterruptedTurn = useCallback(
    () => handleInterruptionCommand("resumeInterruptedTurn"),
    [handleInterruptionCommand],
  );
  const handleDiscardInterruptedTurn = useCallback(
    () => handleInterruptionCommand("discardInterruptedTurn"),
    [handleInterruptionCommand],
  );
  return { handleResumeInterruptedTurn, handleDiscardInterruptedTurn };
}
