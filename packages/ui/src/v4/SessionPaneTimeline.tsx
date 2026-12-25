// Row 3494 (specs/sessionpane-decomposition-row3494.md): JSX section split.
// The timeline cluster rendered as the else branch of the pre-timeline gate
// (SessionPluginReferenceIconBoundary + context providers + ConversationTimeline),
// extracted verbatim. Pure render helper: no hooks, all state stays in SessionPane.
import type { ReactNode } from "react";
import { TID_CHAT_EMPTY } from "@orvlet/shared";
import type {
  AttachmentRef,
  CommandAck,
  ConversationRow,
  ConversationRowTarget,
  ConversationSnapshot,
  QueueItem,
} from "@orvlet/shared/orvlet-protocol-v4";
import { ConversationDraftEmptyState } from "@/v4/ConversationDraftEmptyState.js";
import { ConversationTimeline } from "@/v4/ConversationTimeline.js";
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";
import { hasOlderRows } from "@/v4/conversationProjectionStore.js";
import type { ConversationTurnNavigatorHydrationResult } from "@/v4/conversationTurnNavigatorHelpers.js";
import type { ChatSearchResultHighlightRequest, ConversationFindMatchState } from "@/v4/legacyChatViewTypes.js";
import type { ConversationRetryHandler } from "@/v4/regenerateTurn.js";
import type { EditUserQueryOptions } from "@/v4/ConversationRowView.js";
import type { TranscriptView } from "@/v4/transcriptViews.js";
import { SessionPluginReferenceIconBoundary } from "@/v4/SessionPluginReferenceIconProvider.js";
import { SummarizeUpToContext, type SummarizeUpToContextValue } from "@/v4/SummarizeUpToAction.js";
import { SessionAnnotationsProvider, type SessionAnnotationsContextValue } from "@/v4/SessionAnnotationsContext.js";
import { TurnFailureContinueContext, type TurnFailureContinueAction } from "@/v4/TurnFailureNotice.js";
import {
  ToolLayoutDefaultOpenContext,
  WorkHistoryDefaultOpenContext,
} from "@/ToolCallBlocks/toolLayoutDefaultOpen.js";
import { AnswerFollowUpTargetContext, type AnswerFollowUpTarget } from "@/visualization/InteractiveAnswerFollowUp.js";
import type { ConversationSelectionReference } from "@/lib/conversationSelectionReference.js";

export interface SessionPaneTimelineProps {
  readonly pluginReferenceIconsEnabled: boolean;
  readonly remoteSessionId?: string | null;
  readonly sessionId: string | null;
  readonly workspaceIdentity?: string;
  readonly workspacePath: string;
  readonly summarizeUpToValue: SummarizeUpToContextValue | null;
  readonly sessionAnnotationsValue: SessionAnnotationsContextValue | null;
  readonly transcriptView: TranscriptView;
  readonly answerFollowUpTarget: AnswerFollowUpTarget | null;
  readonly turnFailureContinueAction: TurnFailureContinueAction;
  readonly timelineScrollToBottomRef: { current: (() => void) | null };
  readonly timelineScrollToQueryRef: {
    current: ((target: { unitIndex: number; rowId: number }) => void) | null;
  };
  readonly transcriptRows: readonly ConversationRow[];
  readonly timelineWindowRows: readonly ConversationRow[] | undefined;
  readonly timelineSnapshot: ConversationSnapshot | null;
  readonly pendingGuideProjection: { pendingGuides: readonly QueueItem[] } | null;
  readonly timelineScrollMemoryKey: string | null | undefined;
  readonly rowContext: ConversationRowRenderContext;
  readonly stateLoadingOlder: boolean;
  readonly turnNavigatorDirectoryRevision: number;
  readonly hasDotService: boolean;
  readonly saveDotFeedback: (text: string) => Promise<void>;
  readonly snapshot: ConversationSnapshot | null | undefined;
  readonly bottomDock: ReactNode;
  readonly headerSlot: ReactNode;
  readonly isDraft: boolean;
  readonly compactDraftLayout: boolean;
  readonly statusPanelLayout: "none" | "auto" | "inline";
  readonly focused: boolean;
  readonly conversationFindQuery: string;
  readonly conversationFindActiveIndex: number;
  readonly conversationFindNavigationRequestId: number;
  readonly onConversationFindMatchStateChange?: (state: ConversationFindMatchState) => void;
  readonly searchResultHighlightRequest?: ChatSearchResultHighlightRequest | null;
  readonly onSearchResultHighlightDone?: (requestId: number) => void;
  readonly readOnly: boolean;
  readonly selectionSideChat: boolean;
  readonly blockingInteractionId: unknown;
  readonly selectionSideActionBlocked: boolean;
  readonly forkActionsEnabled: boolean;
  readonly handleFork: (target: ConversationRowTarget) => void;
  readonly retryActionsEnabled: boolean;
  readonly handleRegenerate: ConversationRetryHandler;
  readonly editActionsEnabled: boolean;
  readonly handleEdit: (
    target: ConversationRowTarget,
    newText: string,
    attachments?: readonly AttachmentRef[],
    workspaceMode?: "preserve" | "rewind",
    options?: EditUserQueryOptions,
  ) => Promise<CommandAck | boolean | void> | CommandAck | boolean | void;
  readonly handleLoadOlder: () => Promise<void> | void;
  readonly handleLoadAllOlder: () => Promise<ConversationTurnNavigatorHydrationResult>;
  readonly handleAddSelectionToCurrentTask: (reference: ConversationSelectionReference) => void;
  readonly handleQuoteSelectionInReply: (reference: ConversationSelectionReference, quoteMarkdown?: string) => void;
  readonly handleTranslateSelection: (reference: ConversationSelectionReference) => void;
  readonly handleCiteSelection: (reference: ConversationSelectionReference) => void;
  readonly handleOpenSelectionSideConversation: (reference: ConversationSelectionReference) => void;
}

export function SessionPaneTimeline(props: SessionPaneTimelineProps) {
  const { sessionId, timelineSnapshot } = props;
  return (
    <SessionPluginReferenceIconBoundary
      enabled={props.pluginReferenceIconsEnabled}
      remoteSessionId={props.remoteSessionId}
      sessionId={sessionId}
      workspaceIdentity={props.workspaceIdentity}
      workspacePath={props.workspacePath}
    >
      <SummarizeUpToContext.Provider value={props.summarizeUpToValue}>
        <SessionAnnotationsProvider value={props.sessionAnnotationsValue}>
          {/* Verbose opens tool cards and work history; Summary opens work history so its
            chapter dividers show (it keeps no tool cards). */}
          <WorkHistoryDefaultOpenContext.Provider value={props.transcriptView === "thinking"}>
            <ToolLayoutDefaultOpenContext.Provider
              value={props.transcriptView === "verbose" || props.transcriptView === "summary"}
            >
              <AnswerFollowUpTargetContext.Provider value={props.answerFollowUpTarget}>
                <TurnFailureContinueContext.Provider value={props.turnFailureContinueAction}>
                  <ConversationTimeline
                    scrollToBottomActionRef={props.timelineScrollToBottomRef}
                    scrollToQueryActionRef={props.timelineScrollToQueryRef}
                    rows={props.transcriptRows}
                    recordingRows={props.timelineWindowRows}
                    pendingGuides={timelineSnapshot ? props.pendingGuideProjection?.pendingGuides : []}
                    apiRetry={timelineSnapshot?.control.apiRetry ?? null}
                    totalCount={timelineSnapshot?.rows.totalCount ?? 0}
                    sessionKey={sessionId ?? "draft"}
                    scrollMemoryKey={props.timelineScrollMemoryKey}
                    rowContext={props.rowContext}
                    onFork={props.forkActionsEnabled ? props.handleFork : undefined}
                    onRetry={props.retryActionsEnabled ? props.handleRegenerate : undefined}
                    // Like/Dislike are not offered: the rating was only stored in the local transcript and
                    // nothing reads it (no model, provider or report uses it). Stored ratings stay untouched.
                    onTeachDotFeedback={props.hasDotService ? props.saveDotFeedback : undefined}
                    dotProfileId={props.snapshot?.config?.agentProfile?.id}
                    onEdit={props.editActionsEnabled ? props.handleEdit : undefined}
                    canLoadOlder={timelineSnapshot ? hasOlderRows(timelineSnapshot) : false}
                    loadingOlder={timelineSnapshot ? props.stateLoadingOlder : false}
                    onLoadOlder={props.handleLoadOlder}
                    onLoadAllOlder={props.handleLoadAllOlder}
                    turnNavigatorDirectoryRevision={props.turnNavigatorDirectoryRevision}
                    bottomDock={props.bottomDock}
                    // The plan is one collapsible card at the top of the conversation (phase 2c).
                    headerSlot={props.headerSlot}
                    emptyState={
                      props.isDraft ? (
                        <div data-testid={TID_CHAT_EMPTY} className="w-full">
                          <ConversationDraftEmptyState />
                        </div>
                      ) : null
                    }
                    centerEmptyStateWithDock={props.isDraft}
                    compactEmptyStateWithDock={props.compactDraftLayout}
                    summaryPanelLayout={props.statusPanelLayout}
                    conversationFindQuery={!props.isDraft && props.focused ? props.conversationFindQuery : ""}
                    conversationFindActiveIndex={
                      !props.isDraft && props.focused ? props.conversationFindActiveIndex : -1
                    }
                    conversationFindNavigationRequestId={
                      !props.isDraft && props.focused ? props.conversationFindNavigationRequestId : 0
                    }
                    onConversationFindMatchStateChange={
                      !props.isDraft && props.focused ? props.onConversationFindMatchStateChange : undefined
                    }
                    searchResultHighlightRequest={props.isDraft ? null : props.searchResultHighlightRequest}
                    onSearchResultHighlightDone={props.onSearchResultHighlightDone}
                    sessionPhase={props.isDraft ? undefined : props.snapshot?.control.phase}
                    selectionActions={
                      !props.isDraft && sessionId && !props.readOnly && !props.selectionSideChat
                        ? {
                            enabled: props.focused && !props.blockingInteractionId,
                            sideActionDisabled: props.selectionSideActionBlocked,
                            onAddToCurrentTask: props.handleAddSelectionToCurrentTask,
                            onQuoteInReply: props.handleQuoteSelectionInReply,
                            onTranslate: props.handleTranslateSelection,
                            onCite: props.handleCiteSelection,
                            onAskInSideChat: props.handleOpenSelectionSideConversation,
                          }
                        : undefined
                    }
                  />
                </TurnFailureContinueContext.Provider>
              </AnswerFollowUpTargetContext.Provider>
            </ToolLayoutDefaultOpenContext.Provider>
          </WorkHistoryDefaultOpenContext.Provider>
        </SessionAnnotationsProvider>
      </SummarizeUpToContext.Provider>
    </SessionPluginReferenceIconBoundary>
  );
}
