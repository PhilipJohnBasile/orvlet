// Status-panel model projection for SessionPane (extracted from
// SessionPane.tsx, row 3494). The memo only builds the status panel
// model from the snapshot and git summary; no pane state is written.
import { useMemo } from "react";
import type { GitRepositorySummary } from "@orvlet/shared";
import type {
  ConversationSnapshot,
  RunningSubagentSummary,
  ToolCallRow,
} from "@orvlet/shared/orvlet-protocol-v4";
import {
  buildConversationStatusPanelModel,
} from "@/v4/conversationStatusPanelModel.js";

export interface SessionPaneStatusPanelModelInput {
  isOfficeMode: boolean;
  workspacePath: string;
  gitSummary: GitRepositorySummary | null | undefined;
  gitDirtyFileCount: number | undefined;
  gitWorktreeChangeSummary: { added: number; removed: number } | null | undefined;
  selectionSideChat: boolean;
  snapshot: ConversationSnapshot | null;
  sessionPlans: readonly ToolCallRow[];
  runningSubagents: readonly RunningSubagentSummary[];
}

export function useSessionPaneStatusPanelModel({
  isOfficeMode,
  workspacePath,
  gitSummary,
  gitDirtyFileCount,
  gitWorktreeChangeSummary,
  selectionSideChat,
  snapshot,
  sessionPlans,
  runningSubagents,
}: SessionPaneStatusPanelModelInput) {
  const statusPanelModel = useMemo(
    () =>
      buildConversationStatusPanelModel({
        isOfficeMode,
        workspacePath,
        gitSummary,
        gitDirtyFileCount,
        gitWorktreeChangeSummary,
        goal: selectionSideChat ? null : (snapshot?.goal ?? null),
        sessionPlans: sessionPlans,
        plan: snapshot?.plan ?? null,
        backgroundWorks: snapshot?.backgroundWorks ?? [],
        runningSubagents: runningSubagents,
        workflowRuns: snapshot?.workflowRuns?.runs ?? [],
      }),
    [
      isOfficeMode,
      gitDirtyFileCount,
      gitSummary,
      gitWorktreeChangeSummary,
      snapshot?.backgroundWorks,
      snapshot?.goal,
      snapshot?.plan,
      snapshot?.workflowRuns,
      sessionPlans,
      selectionSideChat,
      runningSubagents,
      workspacePath,
    ],
  );
  return { statusPanelModel };
}
