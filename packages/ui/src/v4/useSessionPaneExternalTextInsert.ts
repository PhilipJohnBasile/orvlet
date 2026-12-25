// External text-insert acknowledgement for SessionPane (extracted from
// SessionPane.tsx, row 3494). The handler only clears one insert request in
// the session store; no pane state is written.
import { useCallback } from "react";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";

export interface SessionPaneExternalTextInsertInput {
  workspacePath: string;
  workspaceIdentity?: string;
}

export function useSessionPaneExternalTextInsert({
  workspacePath,
  workspaceIdentity,
}: SessionPaneExternalTextInsertInput) {
  const handleExternalTextInsertApplied = useCallback(
    (requestId: number) => {
      useOrvletSessionStore
        .getState()
        .clearComposerTextInsertRequest(workspacePath, requestId, workspaceIdentity);
    },
    [workspaceIdentity, workspacePath],
  );
  return { handleExternalTextInsertApplied };
}
