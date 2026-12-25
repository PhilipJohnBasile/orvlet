// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row-action handlers, task config handlers, workflow run / refusal / turn-brief
// handlers, and ConversationRowRenderContext assembly for SessionPane (row 3494).

import {
  useEffect,
  useMemo,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from "react";
import type { SessionAi } from "@orvlet/shared/ai-participants";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import { useDynamicWorkflowAvailability } from "@/hooks/useDynamicWorkflowAvailability.js";
import type { useOptionalPlatform } from "@/hooks/usePlatform.js";
import type { useServices } from "@/hooks/useServices.js";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import type { AssistantPreviewCardsAutoOpenRequest } from "@/lib/assistantPreviewCards.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { OpenAutomationsMain } from "@/lib/taskNavigationHistory.js";
import { logger } from "@/logger.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import type { AssistantPreviewPptxAutoOpenTarget } from "@/v4/assistantPreviewPptxAutoOpen.js";
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";
import type { useV4Conversation } from "@/v4/V4ConversationContext.js";
import { resolveWorkflowResumeHandler } from "@/v4/workflowResumeGate.js";
import { resolveChatLoadingAndModelWait } from "../chatLoadingAndModelWait.js";
import { resolveTurnBriefAvailability } from "../turnBriefAvailability.js";
import { resolveTurnBriefQueueCurrentModel } from "../turnBriefQueueCurrentModel.js";
import { resolveWorkspaceFileRewindEnabled } from "../workspaceFileRewindEnabled.js";
import { useSessionPaneAsyncQuestionActions } from "../useSessionPaneAsyncQuestionActions.js";
import { useSessionPaneOnStopThinking } from "../useSessionPaneOnStopThinking.js";
import { useSessionPaneQueueCurrentModel } from "../useSessionPaneQueueCurrentModel.js";
import { useSessionPaneRefusalHandlers } from "../useSessionPaneRefusalHandlers.js";
import { useSessionPaneRowActionHandlers } from "../useSessionPaneRowActionHandlers.js";
import { useSessionPaneTaskConfigHandlers } from "../useSessionPaneTaskConfigHandlers.js";
import { useSessionPaneTurnBriefHandlers } from "../useSessionPaneTurnBriefHandlers.js";
import { useSessionPaneWorkflowRunHandlers } from "../useSessionPaneWorkflowRunHandlers.js";
import { useSessionPaneWorkflowSessionModel } from "../useSessionPaneWorkflowSessionModel.js";
import type {
  SessionPaneConfigCommandBarrier,
  SessionPaneDispatchCommand,
  SessionPaneDraftConfigControl,
  SessionPaneModelSelectionView,
} from "./types.js";

type ServicesShape = ReturnType<typeof useServices>;
type PlatformShape = ReturnType<typeof useOptionalPlatform>;
type V4ConversationShape = ReturnType<typeof useV4Conversation>;

export interface SessionPaneRowContextControllerInput {
  sessionId: string | null;
  rootSessionId: string | undefined;
  workspacePath: string;
  workspaceHomePath: string | undefined;
  workspaceIdentity: string | undefined;
  remoteSessionId: string | null | undefined;
  readOnly: boolean;
  allowWorkspaceFileRewind: boolean;
  selectionSideChat: boolean;
  snapshot: ConversationSnapshot | null;
  snapshotRef: RefObject<ConversationSnapshot | null>;
  sessionAi: SessionAi;
  modelSelectionView: SessionPaneModelSelectionView;
  theme: ConversationRowRenderContext["theme"];
  codePreviewSettings: ConversationRowRenderContext["codePreviewSettings"];
  messageStreamShowReasoning: boolean;
  reasoningDisplay: ConversationRowRenderContext["reasoningDisplay"];
  reasoningSummaryNote: ConversationRowRenderContext["reasoningSummaryNote"];
  messageStreamShowTodos: boolean;
  toolGroupingExploreEnabled: boolean;
  toolGroupingTerminalEnabled: boolean;
  toolGroupingChangesEnabled: boolean;
  intl: IntlInstance;
  platform: PlatformShape;
  layer: V4ConversationShape["layer"];
  attachmentRead: V4ConversationShape["attachmentRead"];
  attachmentReadRange: V4ConversationShape["attachmentReadRange"];
  orvletSessionService: ServicesShape["orvletSessionService"];
  configCommandBarrier: SessionPaneConfigCommandBarrier;
  prewarmBindingRefForHandlers: RefObject<{ sessionId?: string | null } | null | undefined>;
  sendTextRef: MutableRefObject<((text: string) => Promise<unknown>) | null>;
  handleDraftSetFastMode: SessionPaneDraftConfigControl["handleDraftSetFastMode"];
  handleDraftSetTaskServiceTier: SessionPaneDraftConfigControl["handleDraftSetTaskServiceTier"];
  handleDraftSelectModel: SessionPaneDraftConfigControl["handleDraftSelectModel"];
  dispatchCommand: SessionPaneDispatchCommand;
  setCostDialogOpen: Dispatch<SetStateAction<boolean>>;
  handleNavigateToRow: ConversationRowRenderContext["onNavigateToRow"];
  onOpenBrowserUrl: ((url: string) => void) | undefined;
  onOpenAutomationsMain: OpenAutomationsMain | undefined;
  onOpenCodeViewer: ((source: CodeViewerSource) => void) | undefined;
  handleAutoOpenAssistantPptx: (request: AssistantPreviewCardsAutoOpenRequest) => void;
  assistantPreviewPptxAutoOpenTarget: AssistantPreviewPptxAutoOpenTarget | null;
  onOpenFileLink: ((target: MessageFileLinkTarget) => void) | undefined;
  hasOnOpenSubagentSession: boolean;
  handleOpenSubagentSession: NonNullable<ConversationRowRenderContext["onOpenSubagentSession"]>;
  hasOnOpenPlanDetail: boolean;
  handleOpenPlanDetail: NonNullable<ConversationRowRenderContext["onOpenPlanDetail"]>;
  hasOnOpenWorkflowRun: boolean;
  handleOpenWorkflowRun: NonNullable<ConversationRowRenderContext["onOpenWorkflowRun"]>;
  hasOnOpenWorkflowActorSession: boolean;
  handleOpenWorkflowActorSession: NonNullable<ConversationRowRenderContext["onOpenWorkflowActor"]>;
  hasOnOpenWorkflowWorkspace: boolean;
  handleOpenWorkflowWorkspace: NonNullable<ConversationRowRenderContext["onOpenWorkflowWorkspace"]>;
  hasOnOpenWorkflowArtifact: boolean;
  handleOpenWorkflowArtifact: NonNullable<ConversationRowRenderContext["onOpenWorkflowArtifact"]>;
  canOpenBackgroundTasks: boolean;
  handleOpenBackgroundTasks: () => void;
  workflowRunByToolCallId: ConversationRowRenderContext["workflowRunByToolCallId"];
  workflowRunByRunId: ConversationRowRenderContext["workflowRunByRunId"];
  workflowRunPendingQuestionsByRunId: ConversationRowRenderContext["workflowRunPendingQuestionsByRunId"];
  workflowGraphByToolCallId: ConversationRowRenderContext["workflowGraphByToolCallId"];
  workflowDraftByToolCallId: ConversationRowRenderContext["workflowDraftByToolCallId"];
  handleFetchFileChanges: ConversationRowRenderContext["fetchFileChanges"];
  handlePreviewFileRewind: ConversationRowRenderContext["previewFileRewind"];
  handleApplyFileRewind: ConversationRowRenderContext["applyFileRewind"];
}

export function useSessionPaneRowContextController(input: SessionPaneRowContextControllerInput) {
  const {
    sessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    readOnly,
    selectionSideChat,
    snapshot,
    snapshotRef,
    modelSelectionView,
    dispatchCommand,
  } = input;

  const {
    chatLoadingBlockedByInteraction,
    chatLoadingBlockedByActiveWork,
    modelWaitStartedAt,
    modelWaitProcessed,
    modelWaitTotal,
  } = resolveChatLoadingAndModelWait({ snapshot });
  const { workspaceFileRewindEnabled } = resolveWorkspaceFileRewindEnabled({
    readOnly,
    allowWorkspaceFileRewind: input.allowWorkspaceFileRewind,
  });

  const taskConfigHandlers = useSessionPaneTaskConfigHandlers({
    sessionId,
    dispatchCommand,
    configCommandBarrier: input.configCommandBarrier,
    prewarmBindingRef: input.prewarmBindingRefForHandlers,
    handleDraftSetFastMode: input.handleDraftSetFastMode,
    handleDraftSetTaskServiceTier: input.handleDraftSetTaskServiceTier,
  });

  const rowActionHandlers = useSessionPaneRowActionHandlers({
    sessionId,
    snapshotRef,
    dispatchCommand,
  });

  const { enabled: dynamicWorkflowEnabled } = useDynamicWorkflowAvailability();
  const previousDynamicWorkflowEnabledRef = useRef(dynamicWorkflowEnabled);
  useEffect(() => {
    if (previousDynamicWorkflowEnabledRef.current === dynamicWorkflowEnabled) return;
    previousDynamicWorkflowEnabledRef.current = dynamicWorkflowEnabled;
    let cancelled = false;
    void input.orvletSessionService
      .readWorkspacePresentation({ workspacePath, workspaceIdentity })
      .then((presentation) => {
        if (cancelled) return;
        useOrvletSessionStore
          .getState()
          .setSlashCommands(workspacePath, presentation.slashCommands ?? [], workspaceIdentity);
      })
      .catch((error: unknown) => {
        logger.warn("[v4-pane] slash catalog refresh after the workflow setting changed failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [dynamicWorkflowEnabled, input.orvletSessionService, workspaceIdentity, workspacePath]);

  const { handleResumeWorkflowRun, handleAmendWorkflowRunSettings } =
    useSessionPaneWorkflowRunHandlers({ sessionId, dispatchCommand });
  const { workflowSessionModel } = useSessionPaneWorkflowSessionModel({ sessionId, snapshot });
  const { onStopThinking } = useSessionPaneOnStopThinking({
    platform: input.platform,
    sessionId,
    remoteSessionId,
    modelSelectionView,
    workflowSessionModel,
  });
  const { asyncQuestionActions } = useSessionPaneAsyncQuestionActions({
    sessionId,
    readOnly,
    snapshotRef,
    dispatchCommand,
    layer: input.layer,
  });
  const { handleTurnBriefCommand, handleUndoMemoryChange } = useSessionPaneTurnBriefHandlers({
    sessionId,
    readOnly,
    intl: input.intl,
    dispatchCommand,
  });
  const {
    handleContinueAfterOutputLimit,
    handleRetryWithModel,
    refusedRequestText,
    handleSendSaferFollowUp,
  } = useSessionPaneRefusalHandlers({
    sessionId,
    readOnly,
    intl: input.intl,
    snapshot,
    snapshotRef,
    sendTextRef: input.sendTextRef,
    dispatchCommand,
    handleDraftSelectModel: input.handleDraftSelectModel,
  });

  const { turnBriefsEnabled, queueCurrentProviderId, queueCurrentModelId } =
    resolveTurnBriefQueueCurrentModel({ snapshot });
  const { queueCurrentModel } = useSessionPaneQueueCurrentModel({
    queueCurrentProviderId,
    queueCurrentModelId,
  });
  const { turnBriefModelLabel, turnBriefAvailable } = resolveTurnBriefAvailability({
    snapshot,
    readOnly,
    sessionAi: input.sessionAi,
    turnBriefsEnabled,
  });

  const rowContext = useMemo<ConversationRowRenderContext>(
    () => ({
      workspacePath,
      workspaceHomePath: input.workspaceHomePath,
      asyncQuestionActions,
      onTurnBriefCommand: turnBriefAvailable ? handleTurnBriefCommand : undefined,
      onUndoMemoryChange: readOnly ? undefined : handleUndoMemoryChange,
      onRetryWithModel: readOnly ? undefined : handleRetryWithModel,
      refusedRequestText,
      onSendSaferFollowUp: readOnly ? undefined : handleSendSaferFollowUp,
      onContinueAfterOutputLimit: readOnly ? undefined : handleContinueAfterOutputLimit,
      onOpenTaskBudget: () => input.setCostDialogOpen(true),
      turnBriefsEnabled,
      turnBriefModelLabel,
      workspaceIdentity,
      workspaceRemoteSessionId: remoteSessionId ?? undefined,
      modelSelectionView,
      logEpoch: snapshot?.logEpoch,
      theme: input.theme,
      codePreviewSettings: input.codePreviewSettings,
      sessionId,
      rootSessionId: input.rootSessionId ?? sessionId,
      chatLoadingBlockedByActiveWork,
      chatLoadingBlockedByInteraction,
      modelWaitStartedAt,
      modelWaitProcessed,
      modelWaitTotal,
      messageStreamShowReasoning: input.messageStreamShowReasoning,
      reasoningDisplay: input.reasoningDisplay,
      reasoningSummaryNote: input.reasoningSummaryNote,
      messageStreamShowTodos: input.messageStreamShowTodos,
      toolGroupingExploreEnabled: input.toolGroupingExploreEnabled,
      toolGroupingTerminalEnabled: input.toolGroupingTerminalEnabled,
      toolGroupingChangesEnabled: input.toolGroupingChangesEnabled,
      onNavigateToRow: input.handleNavigateToRow,
      onOpenBrowserUrl: input.onOpenBrowserUrl,
      onOpenAutomationsMain: input.onOpenAutomationsMain,
      onOpenCodeViewer: input.onOpenCodeViewer,
      onAutoOpenAssistantPptx: input.handleAutoOpenAssistantPptx,
      assistantPreviewPptxAutoOpenTarget: input.assistantPreviewPptxAutoOpenTarget,
      onOpenFileLink: input.onOpenFileLink,
      onOpenSubagentSession: input.hasOnOpenSubagentSession
        ? input.handleOpenSubagentSession
        : undefined,
      onOpenPlanDetail: input.hasOnOpenPlanDetail ? input.handleOpenPlanDetail : undefined,
      onOpenWorkflowRun: input.hasOnOpenWorkflowRun ? input.handleOpenWorkflowRun : undefined,
      onOpenWorkflowActor: input.hasOnOpenWorkflowActorSession
        ? input.handleOpenWorkflowActorSession
        : undefined,
      onOpenWorkflowWorkspace: input.hasOnOpenWorkflowWorkspace
        ? input.handleOpenWorkflowWorkspace
        : undefined,
      onOpenWorkflowArtifact: input.hasOnOpenWorkflowArtifact
        ? input.handleOpenWorkflowArtifact
        : undefined,
      onCancelBackgroundWork: readOnly ? undefined : taskConfigHandlers.handleCancelBackgroundWork,
      onOpenBackgroundTasks: input.canOpenBackgroundTasks
        ? input.handleOpenBackgroundTasks
        : undefined,
      onPauseApprovalReviewer: readOnly ? undefined : rowActionHandlers.handlePauseApprovalReviewer,
      onRetryDeniedToolCall: readOnly ? undefined : rowActionHandlers.handleRetryDeniedToolCall,
      onEditAssistantMessage:
        readOnly || selectionSideChat ? undefined : rowActionHandlers.handleEditAssistantMessage,
      getAssistantReasoningText: rowActionHandlers.getAssistantReasoningText,
      onResumeWorkflowRun: resolveWorkflowResumeHandler({
        readOnly,
        dynamicWorkflowEnabled,
        handler: handleResumeWorkflowRun,
      }),
      onAmendWorkflowRunSettings: sessionId
        ? resolveWorkflowResumeHandler({
            readOnly,
            dynamicWorkflowEnabled,
            handler: handleAmendWorkflowRunSettings,
          })
        : undefined,
      ...(workflowSessionModel === undefined ? {} : { workflowSessionModel }),
      ...(onStopThinking ? { onStopThinking } : {}),
      workflowRunByToolCallId: input.workflowRunByToolCallId,
      workflowRunByRunId: input.workflowRunByRunId,
      workflowRunPendingQuestionsByRunId: input.workflowRunPendingQuestionsByRunId,
      workflowGraphByToolCallId: input.workflowGraphByToolCallId,
      workflowDraftByToolCallId: input.workflowDraftByToolCallId,
      fetchFileChanges: input.handleFetchFileChanges,
      previewFileRewind: workspaceFileRewindEnabled ? input.handlePreviewFileRewind : undefined,
      applyFileRewind: workspaceFileRewindEnabled ? input.handleApplyFileRewind : undefined,
      readAttachment: input.attachmentRead,
      readAttachmentRange: input.attachmentReadRange,
    }),
    [
      turnBriefAvailable,
      asyncQuestionActions,
      handleTurnBriefCommand,
      handleUndoMemoryChange,
      handleRetryWithModel,
      refusedRequestText,
      handleSendSaferFollowUp,
      handleContinueAfterOutputLimit,
      readOnly,
      selectionSideChat,
      turnBriefsEnabled,
      turnBriefModelLabel,
      workspacePath,
      input.workspaceHomePath,
      workspaceIdentity,
      remoteSessionId,
      modelSelectionView,
      snapshot?.logEpoch,
      input.theme,
      input.codePreviewSettings,
      sessionId,
      input.rootSessionId,
      chatLoadingBlockedByActiveWork,
      chatLoadingBlockedByInteraction,
      modelWaitStartedAt,
      modelWaitProcessed,
      modelWaitTotal,
      input.messageStreamShowReasoning,
      input.reasoningDisplay,
      input.reasoningSummaryNote,
      input.messageStreamShowTodos,
      input.toolGroupingExploreEnabled,
      input.toolGroupingTerminalEnabled,
      input.toolGroupingChangesEnabled,
      input.handleNavigateToRow,
      input.onOpenBrowserUrl,
      input.onOpenAutomationsMain,
      input.onOpenCodeViewer,
      input.handleAutoOpenAssistantPptx,
      input.assistantPreviewPptxAutoOpenTarget,
      input.onOpenFileLink,
      input.hasOnOpenSubagentSession,
      input.handleOpenSubagentSession,
      input.hasOnOpenPlanDetail,
      input.handleOpenPlanDetail,
      input.hasOnOpenWorkflowRun,
      input.handleOpenWorkflowRun,
      input.hasOnOpenWorkflowActorSession,
      input.handleOpenWorkflowActorSession,
      input.hasOnOpenWorkflowWorkspace,
      input.handleOpenWorkflowWorkspace,
      input.hasOnOpenWorkflowArtifact,
      input.handleOpenWorkflowArtifact,
      taskConfigHandlers.handleCancelBackgroundWork,
      input.canOpenBackgroundTasks,
      input.handleOpenBackgroundTasks,
      rowActionHandlers.handlePauseApprovalReviewer,
      rowActionHandlers.handleRetryDeniedToolCall,
      rowActionHandlers.handleEditAssistantMessage,
      rowActionHandlers.getAssistantReasoningText,
      dynamicWorkflowEnabled,
      handleResumeWorkflowRun,
      handleAmendWorkflowRunSettings,
      workflowSessionModel,
      onStopThinking,
      input.workflowRunByToolCallId,
      input.workflowRunByRunId,
      input.workflowRunPendingQuestionsByRunId,
      input.workflowGraphByToolCallId,
      input.workflowDraftByToolCallId,
      workspaceFileRewindEnabled,
      input.handleFetchFileChanges,
      input.handlePreviewFileRewind,
      input.handleApplyFileRewind,
      input.attachmentRead,
      input.attachmentReadRange,
      input.setCostDialogOpen,
    ],
  );

  return {
    ...taskConfigHandlers,
    queueCurrentModel,
    rowContext,
  };
}
