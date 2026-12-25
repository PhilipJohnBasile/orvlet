// Workflow-run panel opener for SessionPane (extracted from SessionPane.tsx, row 3494).
// The handler only completes the parent session scope on the panel target and
// forwards it to the side-tab opener; no pane state is written.
import { useCallback } from "react";
import type { ConversationStatusPanelWorkflowRunTarget } from "@/v4/conversationStatusPanelModel.js";
import type { OpenWorkflowRunSideTabRequest } from "@/lib/workspaceSidePane.js";

export interface SessionPaneWorkflowRunPanelOpenerInput {
  sessionId: string | null;
  handleOpenWorkflowRun: (request: OpenWorkflowRunSideTabRequest) => void;
}

export function useSessionPaneWorkflowRunPanelOpener({
  sessionId,
  handleOpenWorkflowRun,
}: SessionPaneWorkflowRunPanelOpenerInput) {
  const handleOpenWorkflowRunFromPanel = useCallback(
    (target: ConversationStatusPanelWorkflowRunTarget) => {
      if (!sessionId) return;
      handleOpenWorkflowRun({ ...target, parentSessionId: sessionId });
    },
    [handleOpenWorkflowRun, sessionId],
  );
  return { handleOpenWorkflowRunFromPanel };
}
