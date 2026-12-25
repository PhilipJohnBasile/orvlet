// Row 3494 (specs/sessionpane-decomposition-row3494.md): JSX section split.
// The ConversationStatusPanel rendered below the conversation header,
// extracted verbatim. Pure render helper: no hooks, all state stays in SessionPane.
import type {
  GitChangeSourceId,
  GitRepositorySummary,
  OrvletTaskChangeSummary,
} from "@orvlet/shared";
import type {
  BackgroundWorkSummary,
  ConversationSnapshot,
  ToolCallRow,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { ChatViewSummaryPanelVariant } from "@/v4/legacyChatViewTypes.js";
import type {
  OpenBackgroundBashSideTabRequest,
  OpenPlanDetailSideTabRequest,
  OpenScopedPlanDetailSideTabRequest,
  OpenScopedSubagentDirectorySideTabRequest,
  OpenScopedSubagentSideTabRequest,
  OpenScopedWorkflowRunDirectorySideTabRequest,
  OpenScopedWorkflowRunSideTabRequest,
  OpenSubagentDirectorySideTabRequest,
  OpenSubagentSideTabRequest,
  OpenWorkflowRunDirectorySideTabRequest,
} from "@/lib/workspaceSidePane.js";
import type { ConversationStatusPanelWorkflowRunTarget } from "@/v4/conversationStatusPanelModel.js";
import { ConversationStatusPanel } from "@/v4/ConversationStatusPanel.js";

export interface SessionPaneStatusPanelProps {
  readonly isDraft: boolean;
  readonly hasSplitOrPaneHeader: boolean;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly gitSummary?: GitRepositorySummary | null;
  readonly gitDirtyFileCount?: number;
  readonly gitWorktreeReviewSourceId?: GitChangeSourceId | null;
  readonly gitWorktreeChangeSummary?: { added: number; removed: number } | null;
  readonly activeTaskChangeSummary?: OrvletTaskChangeSummary | null;
  readonly selectionSideChat: boolean;
  readonly snapshot: ConversationSnapshot | null | undefined;
  readonly sessionPlans: readonly ToolCallRow[];
  readonly subagents: NonNullable<ConversationSnapshot["subagents"]>;
  readonly sessionId: string | null;
  readonly rootSessionId?: string;
  readonly statusPanelLayout: "none" | "auto" | "inline";
  readonly effectiveSummaryPanelVariantOverride: ChatViewSummaryPanelVariant | null;
  readonly handleSummaryPanelVariantChange: (variant: ChatViewSummaryPanelVariant | null) => void;
  readonly terminalSectionOpen: boolean;
  readonly setTerminalSectionOpen: (open: boolean) => void;
  readonly agentSectionOpen: boolean;
  readonly setAgentSectionOpen: (open: boolean) => void;
  readonly workflowSectionOpen: boolean;
  readonly setWorkflowSectionOpen: (open: boolean) => void;
  readonly onRefreshGit?: () => void;
  readonly onOpenGitReview?: (sourceId?: GitChangeSourceId) => void;
  readonly readOnly: boolean;
  readonly handlePauseGoal: () => void;
  readonly handleResumeGoal: () => void;
  readonly onOpenPlanDetail?: (request: OpenScopedPlanDetailSideTabRequest) => void;
  readonly handleOpenPlanDetail: (request: OpenPlanDetailSideTabRequest) => void;
  readonly onOpenBackgroundBash?: (request: OpenBackgroundBashSideTabRequest) => void;
  readonly remoteSessionId?: string | null;
  readonly handleCancelBackgroundWork: (workId: string) => void;
  readonly onOpenSubagentSession?: (request: OpenScopedSubagentSideTabRequest) => void;
  readonly handleOpenSubagentSession: (request: OpenSubagentSideTabRequest) => void;
  readonly onOpenSubagentDirectory?: (request: OpenScopedSubagentDirectorySideTabRequest) => void;
  readonly handleOpenSubagentDirectory: (request: OpenSubagentDirectorySideTabRequest) => void;
  readonly onOpenWorkflowRun?: (request: OpenScopedWorkflowRunSideTabRequest) => void;
  readonly handleOpenWorkflowRunFromPanel: (target: ConversationStatusPanelWorkflowRunTarget) => void;
  readonly endedWorkflowRunCount: number;
  readonly onOpenWorkflowRunDirectory?: (request: OpenScopedWorkflowRunDirectorySideTabRequest) => void;
  readonly handleOpenWorkflowRunDirectoryFromPanel: (request: OpenWorkflowRunDirectorySideTabRequest) => void;
}

export function SessionPaneStatusPanel(props: SessionPaneStatusPanelProps) {
  if (props.isDraft) return null;
  const { snapshot, sessionId } = props;
  return (
    <ConversationStatusPanel
      hasConversationHeader={props.hasSplitOrPaneHeader}
      workspacePath={props.workspacePath}
      workspaceIdentity={props.workspaceIdentity}
      gitSummary={props.gitSummary}
      gitDirtyFileCount={props.gitDirtyFileCount}
      gitWorktreeReviewSourceId={props.gitWorktreeReviewSourceId}
      gitWorktreeChangeSummary={props.gitWorktreeChangeSummary}
      activeTaskChangeSummary={props.activeTaskChangeSummary}
      goal={props.selectionSideChat ? null : (snapshot?.goal ?? null)}
      sessionPlans={props.sessionPlans}
      plan={snapshot?.plan ?? null}
      backgroundWorks={snapshot?.backgroundWorks ?? []}
      runningSubagents={props.subagents.running}
      workflowRuns={snapshot?.workflowRuns?.runs ?? []}
      endedSubagentCount={props.subagents.endedTotal}
      rootSessionId={props.rootSessionId ?? sessionId ?? undefined}
      parentSessionId={sessionId ?? undefined}
      layoutMode={props.statusPanelLayout}
      summaryPanelVariantOverride={props.effectiveSummaryPanelVariantOverride}
      onVariantChange={props.handleSummaryPanelVariantChange}
      terminalSectionOpen={props.terminalSectionOpen}
      onTerminalSectionOpenChange={props.setTerminalSectionOpen}
      agentSectionOpen={props.agentSectionOpen}
      onAgentSectionOpenChange={props.setAgentSectionOpen}
      workflowSectionOpen={props.workflowSectionOpen}
      onWorkflowSectionOpenChange={props.setWorkflowSectionOpen}
      onRefreshGit={props.onRefreshGit}
      onOpenGitReview={props.onOpenGitReview}
      onPauseGoal={
        !props.readOnly && !props.selectionSideChat && snapshot?.availability.pauseGoal.allowed
          ? props.handlePauseGoal
          : undefined
      }
      onResumeGoal={
        !props.readOnly && !props.selectionSideChat && snapshot?.availability.resumeGoal.allowed
          ? props.handleResumeGoal
          : undefined
      }
      onOpenPlanDetail={props.onOpenPlanDetail ? props.handleOpenPlanDetail : undefined}
      onOpenBackgroundBash={
        props.onOpenBackgroundBash && sessionId
          ? (work: BackgroundWorkSummary) =>
              props.onOpenBackgroundBash!({
                workspacePath: props.workspacePath,
                workspaceIdentity: props.workspaceIdentity ?? undefined,
                remoteSessionId: props.remoteSessionId ?? undefined,
                rootSessionId: props.rootSessionId ?? sessionId,
                sessionId,
                workId: work.workId,
                title: work.title,
              })
          : undefined
      }
      onCancelBackgroundWork={props.readOnly ? undefined : props.handleCancelBackgroundWork}
      onOpenSubagentSession={props.onOpenSubagentSession ? props.handleOpenSubagentSession : undefined}
      onOpenSubagentDirectory={
        props.onOpenSubagentDirectory ? props.handleOpenSubagentDirectory : undefined
      }
      onOpenWorkflowRun={
        props.onOpenWorkflowRun && sessionId ? props.handleOpenWorkflowRunFromPanel : undefined
      }
      endedWorkflowRunCount={props.endedWorkflowRunCount}
      onOpenWorkflowRunDirectory={
        props.onOpenWorkflowRunDirectory ? props.handleOpenWorkflowRunDirectoryFromPanel : undefined
      }
    />
  );
}
