// Row-navigation handler for SessionPane (extracted from SessionPane.tsx, row 3494).
// The handler only forwards a fork target to the host's session-created prop;
// no pane state is written.
import { useCallback } from "react";

export interface SessionPaneNavigateToRowInput {
  sessionId: string | null;
  onSessionCreated?: (sessionId: string) => void;
}

export function useSessionPaneNavigateToRow({
  sessionId,
  onSessionCreated,
}: SessionPaneNavigateToRowInput) {
  const handleNavigateToRow = useCallback(
    (targetSessionId: string, _rowId: number) => {
      if (!targetSessionId || targetSessionId === sessionId) {
        return;
      }
      onSessionCreated?.(targetSessionId);
    },
    [onSessionCreated, sessionId],
  );
  return { handleNavigateToRow };
}
