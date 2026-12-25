// Sole-running-workflow-run-target projection for SessionPane
// (extracted from SessionPane.tsx, row 3494). The memo only resolves the
// single openable workflow run when the host can open it; no pane state
// is written.
import { useMemo } from "react";
import type { OpenScopedWorkflowRunSideTabRequest } from "@/lib/workspaceSidePane.js";
import {
  resolveSoleRunningWorkflowRunTarget,
  type ConversationStatusPanelModel,
} from "@/v4/conversationStatusPanelModel.js";

export interface SessionPaneSoleRunningWorkflowRunTargetInput {
  onOpenWorkflowRun: ((request: OpenScopedWorkflowRunSideTabRequest) => void) | undefined;
  statusPanelModel: ConversationStatusPanelModel;
}

export function useSessionPaneSoleRunningWorkflowRunTarget({
  onOpenWorkflowRun,
  statusPanelModel,
}: SessionPaneSoleRunningWorkflowRunTargetInput) {
  const soleRunningWorkflowRunTarget = useMemo(
    () => (onOpenWorkflowRun ? resolveSoleRunningWorkflowRunTarget(statusPanelModel) : null),
    [onOpenWorkflowRun, statusPanelModel],
  );
  return { soleRunningWorkflowRunTarget };
}
