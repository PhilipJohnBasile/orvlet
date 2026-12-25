// Open-running-background-works handler for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only routes to the single
// openable workflow run, the background-tasks opener, or the section
// panels; no pane state is written.
import { useCallback } from "react";
import type { ConversationStatusPanelWorkflowRunTarget } from "@/v4/conversationStatusPanelModel.js";
import type { ChatViewSummaryPanelVariant } from "@/v4/legacyChatViewTypes.js";

export interface SessionPaneHandleOpenRunningBackgroundWorksInput {
  runningBackgroundWorkCount: number;
  soleRunningWorkflowRunTarget: ConversationStatusPanelWorkflowRunTarget | null;
  handleOpenWorkflowRunFromPanel: (target: ConversationStatusPanelWorkflowRunTarget) => void;
  canOpenBackgroundTasks: boolean;
  handleOpenBackgroundTasks: (workId?: string) => void;
  setTerminalSectionOpen: (value: boolean) => void;
  setAgentSectionOpen: (value: boolean) => void;
  setWorkflowSectionOpen: (value: boolean) => void;
  handleSummaryPanelVariantChange: (variant: ChatViewSummaryPanelVariant | null) => void;
  runningTerminalCount: number;
  runningAgentCount: number;
  runningWorkflowCount: number;
}

export function useSessionPaneHandleOpenRunningBackgroundWorks({
  runningBackgroundWorkCount,
  soleRunningWorkflowRunTarget,
  handleOpenWorkflowRunFromPanel,
  canOpenBackgroundTasks,
  handleOpenBackgroundTasks,
  setTerminalSectionOpen,
  setAgentSectionOpen,
  setWorkflowSectionOpen,
  handleSummaryPanelVariantChange,
  runningTerminalCount,
  runningAgentCount,
  runningWorkflowCount,
}: SessionPaneHandleOpenRunningBackgroundWorksInput) {
  const handleOpenRunningBackgroundWorks = useCallback(() => {
    if (runningBackgroundWorkCount === 0) return;
    if (soleRunningWorkflowRunTarget) {
      // The same with the panel handler: There is no second open route.
      handleOpenWorkflowRunFromPanel(soleRunningWorkflowRunTarget);
      return;
    }
    if (canOpenBackgroundTasks) {
      handleOpenBackgroundTasks();
      return;
    }
    // The Product Rules: Composer It is the entrance to all real-time activities; a click after the division dissolves will still open all non-push types,
    // But the three blocks remain independently overlaped and cannot share one more open The Bull is worth.
    setTerminalSectionOpen(runningTerminalCount > 0);
    setAgentSectionOpen(runningAgentCount > 0);
    setWorkflowSectionOpen(runningWorkflowCount > 0);
    handleSummaryPanelVariantChange("panel");
  }, [
    canOpenBackgroundTasks,
    handleOpenBackgroundTasks,
    handleOpenWorkflowRunFromPanel,
    handleSummaryPanelVariantChange,
    runningAgentCount,
    runningBackgroundWorkCount,
    runningTerminalCount,
    runningWorkflowCount,
    soleRunningWorkflowRunTarget,
  ]);
  return { handleOpenRunningBackgroundWorks };
}
