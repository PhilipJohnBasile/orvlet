// Barge-in stop for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only forwards the stop handler; no pane
// state is written.
import { useCallback } from "react";

export interface SessionPaneStopTurnForBargeInInput {
  handleStop: (source: "button" | "escape") => void;
}

export function useSessionPaneStopTurnForBargeIn({
  handleStop,
}: SessionPaneStopTurnForBargeInInput) {
  const stopTurnForBargeIn = useCallback(() => handleStop("button"), [handleStop]);
  return { stopTurnForBargeIn };
}
