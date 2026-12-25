// Row 3494 (specs/sessionpane-decomposition-row3494.md): JSX section split.
// The conversation layout container (header, status panel and pre-timeline /
// timeline cluster) rendered inside SessionPane's return, extracted verbatim.
// Pure render helper: no hooks, all state stays in SessionPane.
import type { RefObject } from "react";
import { SessionPaneConversationHeader, type SessionPaneConversationHeaderProps } from "./SessionPaneConversationHeader.js";
import { SessionPaneStatusPanel, type SessionPaneStatusPanelProps } from "./SessionPaneStatusPanel.js";
import { SessionPanePreTimeline, type SessionPanePreTimelineProps } from "./SessionPanePreTimeline.js";
import { SessionPaneTimeline, type SessionPaneTimelineProps } from "./SessionPaneTimeline.js";
import { SessionPanePlanHeaderSlot, type SessionPanePlanHeaderSlotProps } from "./SessionPanePlanHeaderSlot.js";

export interface SessionPaneConversationLayoutProps
  extends SessionPaneConversationHeaderProps,
    SessionPaneStatusPanelProps,
    Omit<SessionPanePreTimelineProps, "children">,
    Omit<SessionPaneTimelineProps, "headerSlot">,
    SessionPanePlanHeaderSlotProps {
  readonly conversationLayoutContainerRef: RefObject<HTMLDivElement | null>;
}

export function SessionPaneConversationLayout(props: SessionPaneConversationLayoutProps) {
  return (
    <div
      ref={props.conversationLayoutContainerRef}
      data-v4-draft-cosmic-stage={props.isDraft ? "true" : undefined}
      className="@container/conversation relative flex min-h-0 flex-1 flex-col"
    >
      <SessionPaneConversationHeader
        snapshot={props.snapshot}
        statusPanelLayout={props.statusPanelLayout}
        onSplitRight={props.onSplitRight}
        onSplitDown={props.onSplitDown}
        onSplitDownFullWidth={props.onSplitDownFullWidth}
        bottomSpan={props.bottomSpan}
        onToggleBottomSpan={props.onToggleBottomSpan}
        onClosePane={props.onClosePane}
        onPaneDragStart={props.onPaneDragStart}
        onPaneDragEnd={props.onPaneDragEnd}
        onPanePointerDown={props.onPanePointerDown}
        workspaceBadge={props.workspaceBadge}
        sessionAi={props.sessionAi}
        sessionId={props.sessionId}
        modelSelectionView={props.modelSelectionView}
        requestCompact={props.requestCompact}
        keepForPrompt={props.keepForPrompt}
        taskLoopChipVisible={props.taskLoopChipVisible}
        taskLoop={props.taskLoop}
        taskLoopService={props.taskLoopService}
        hasSplitOrPaneHeader={props.hasSplitOrPaneHeader}
        branchPullRequestMenu={props.branchPullRequestMenu}
      />
      <SessionPaneStatusPanel
        isDraft={props.isDraft}
        hasSplitOrPaneHeader={props.hasSplitOrPaneHeader}
        workspacePath={props.workspacePath}
        workspaceIdentity={props.workspaceIdentity}
        gitSummary={props.gitSummary}
        gitDirtyFileCount={props.gitDirtyFileCount}
        gitWorktreeReviewSourceId={props.gitWorktreeReviewSourceId}
        gitWorktreeChangeSummary={props.gitWorktreeChangeSummary}
        activeTaskChangeSummary={props.activeTaskChangeSummary}
        selectionSideChat={props.selectionSideChat}
        snapshot={props.snapshot}
        sessionPlans={props.sessionPlans}
        subagents={props.subagents}
        sessionId={props.sessionId}
        rootSessionId={props.rootSessionId}
        statusPanelLayout={props.statusPanelLayout}
        effectiveSummaryPanelVariantOverride={props.effectiveSummaryPanelVariantOverride}
        handleSummaryPanelVariantChange={props.handleSummaryPanelVariantChange}
        terminalSectionOpen={props.terminalSectionOpen}
        setTerminalSectionOpen={props.setTerminalSectionOpen}
        agentSectionOpen={props.agentSectionOpen}
        setAgentSectionOpen={props.setAgentSectionOpen}
        workflowSectionOpen={props.workflowSectionOpen}
        setWorkflowSectionOpen={props.setWorkflowSectionOpen}
        onRefreshGit={props.onRefreshGit}
        onOpenGitReview={props.onOpenGitReview}
        readOnly={props.readOnly}
        handlePauseGoal={props.handlePauseGoal}
        handleResumeGoal={props.handleResumeGoal}
        onOpenPlanDetail={props.onOpenPlanDetail}
        handleOpenPlanDetail={props.handleOpenPlanDetail}
        onOpenBackgroundBash={props.onOpenBackgroundBash}
        remoteSessionId={props.remoteSessionId}
        handleCancelBackgroundWork={props.handleCancelBackgroundWork}
        onOpenSubagentSession={props.onOpenSubagentSession}
        handleOpenSubagentSession={props.handleOpenSubagentSession}
        onOpenSubagentDirectory={props.onOpenSubagentDirectory}
        handleOpenSubagentDirectory={props.handleOpenSubagentDirectory}
        onOpenWorkflowRun={props.onOpenWorkflowRun}
        handleOpenWorkflowRunFromPanel={props.handleOpenWorkflowRunFromPanel}
        endedWorkflowRunCount={props.endedWorkflowRunCount}
        onOpenWorkflowRunDirectory={props.onOpenWorkflowRunDirectory}
        handleOpenWorkflowRunDirectoryFromPanel={props.handleOpenWorkflowRunDirectoryFromPanel}
      />
      <SessionPanePreTimeline
        sessionId={props.sessionId}
        sessionLeaseReady={props.sessionLeaseReady}
        timelineSnapshot={props.timelineSnapshot}
        temporarySession={props.temporarySession}
        orvletTaskService={props.orvletTaskService}
        workspacePath={props.workspacePath}
        workspaceIdentity={props.workspaceIdentity}
        remoteSessionId={props.remoteSessionId}
        readOnly={props.readOnly}
        controlLastError={props.controlLastError}
        terminalHandoff={props.terminalHandoff}
        terminalHandoffService={props.terminalHandoffService}
        errored={props.errored}
        autoReconnect={props.autoReconnect}
        stateLastError={props.stateLastError}
        intl={props.intl}
        handleManualReconnect={props.handleManualReconnect}
        handleRetrySubscribe={props.handleRetrySubscribe}
        connecting={props.connecting}
      >
        <SessionPaneTimeline
          pluginReferenceIconsEnabled={props.pluginReferenceIconsEnabled}
          remoteSessionId={props.remoteSessionId}
          sessionId={props.sessionId}
          workspaceIdentity={props.workspaceIdentity}
          workspacePath={props.workspacePath}
          summarizeUpToValue={props.summarizeUpToValue}
          sessionAnnotationsValue={props.sessionAnnotationsValue}
          transcriptView={props.transcriptView}
          answerFollowUpTarget={props.answerFollowUpTarget}
          turnFailureContinueAction={props.turnFailureContinueAction}
          timelineScrollToBottomRef={props.timelineScrollToBottomRef}
          timelineScrollToQueryRef={props.timelineScrollToQueryRef}
          transcriptRows={props.transcriptRows}
          timelineWindowRows={props.timelineWindowRows}
          timelineSnapshot={props.timelineSnapshot}
          pendingGuideProjection={props.pendingGuideProjection}
          timelineScrollMemoryKey={props.timelineScrollMemoryKey}
          rowContext={props.rowContext}
          stateLoadingOlder={props.stateLoadingOlder}
          turnNavigatorDirectoryRevision={props.turnNavigatorDirectoryRevision}
          hasDotService={props.hasDotService}
          saveDotFeedback={props.saveDotFeedback}
          snapshot={props.snapshot}
          bottomDock={props.bottomDock}
          headerSlot={
            <SessionPanePlanHeaderSlot
              isDraft={props.isDraft}
              sessionId={props.sessionId}
              snapshot={props.snapshot}
              selectionSideChat={props.selectionSideChat}
              hasSplitOrPaneHeader={props.hasSplitOrPaneHeader}
              branchPullRequestMenu={props.branchPullRequestMenu}
              workspacePath={props.workspacePath}
              workspaceIdentity={props.workspaceIdentity}
              remoteSessionId={props.remoteSessionId}
              readOnly={props.readOnly}
              activeTaskChangeSummary={props.activeTaskChangeSummary}
              orvletAgentService={props.orvletAgentService}
            />
          }
          isDraft={props.isDraft}
          compactDraftLayout={props.compactDraftLayout}
          statusPanelLayout={props.statusPanelLayout}
          focused={props.focused}
          conversationFindQuery={props.conversationFindQuery}
          conversationFindActiveIndex={props.conversationFindActiveIndex}
          conversationFindNavigationRequestId={props.conversationFindNavigationRequestId}
          onConversationFindMatchStateChange={props.onConversationFindMatchStateChange}
          searchResultHighlightRequest={props.searchResultHighlightRequest}
          onSearchResultHighlightDone={props.onSearchResultHighlightDone}
          readOnly={props.readOnly}
          selectionSideChat={props.selectionSideChat}
          blockingInteractionId={props.blockingInteractionId}
          selectionSideActionBlocked={props.selectionSideActionBlocked}
          forkActionsEnabled={props.forkActionsEnabled}
          handleFork={props.handleFork}
          retryActionsEnabled={props.retryActionsEnabled}
          handleRegenerate={props.handleRegenerate}
          editActionsEnabled={props.editActionsEnabled}
          handleEdit={props.handleEdit}
          handleLoadOlder={props.handleLoadOlder}
          handleLoadAllOlder={props.handleLoadAllOlder}
          handleAddSelectionToCurrentTask={props.handleAddSelectionToCurrentTask}
          handleQuoteSelectionInReply={props.handleQuoteSelectionInReply}
          handleTranslateSelection={props.handleTranslateSelection}
          handleCiteSelection={props.handleCiteSelection}
          handleOpenSelectionSideConversation={props.handleOpenSelectionSideConversation}
        />
      </SessionPanePreTimeline>
    </div>
  );
}
