// Dismiss-pending-recovery handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only dismisses the current
// recoverable command through the pending-command registry; no pane
// state is written.
import { useCallback } from "react";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";

export interface SessionPaneHandleDismissPendingRecoveryInput {
  recoverableCommand: { sessionId: string | null; commandId: string } | null;
}

export function useSessionPaneHandleDismissPendingRecovery({
  recoverableCommand,
}: SessionPaneHandleDismissPendingRecoveryInput) {
  const handleDismissPendingRecovery = useCallback(() => {
    if (!recoverableCommand) return;
    pendingCommandRegistry.dismissRecovery(
      recoverableCommand.sessionId,
      recoverableCommand.commandId,
    );
  }, [recoverableCommand]);
  return { handleDismissPendingRecovery };
}
