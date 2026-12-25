// Stop-from-button handler for SessionPane (extracted from SessionPane.tsx,
// row 3494). The callback only forwards the button source to handleStop;
// no pane state is written.
import { useCallback } from "react";

export interface SessionPaneHandleStopFromButtonInput {
  handleStop: (source: "button" | "escape") => void;
}

export function useSessionPaneHandleStopFromButton({
  handleStop,
}: SessionPaneHandleStopFromButtonInput) {
  // handleStop with source The parameters ( button / escape Two call points, but ConversationComposer is memo:
  // Write directly onStop={() => handleStop("button")} Every time render replace the reference in every case, memo White to do, and composer
  // Exactly the components that can be rendered every entry. here fixed button The version is not moving handleStop Double entrance design.
  const handleStopFromButton = useCallback(() => handleStop("button"), [handleStop]);
  return { handleStopFromButton };
}
