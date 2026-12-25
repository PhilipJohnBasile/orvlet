// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 3494, option 1 (subcomponent extraction by concern): the conversation
// composer's prop assembly, moved out of SessionPane unchanged. SessionPane
// still owns every handler and piece of state; this component only computes
// the same read-only/draft/focus ternaries and renders ConversationComposer.

import type { ReactNode } from "react";

import {
  ConversationComposer,
  type ConversationComposerProps,
} from "@/v4/ConversationComposer.js";

export interface SessionPaneComposerNodeProps {
  readOnly: boolean;
  isDraft: boolean;
  focused: boolean;
  activeQueueEdit: unknown;
  connecting: boolean;
  draftRuntimeRebuilding: boolean;
  queueEditActiveForCurrentComposer: boolean;
  canOpenBackgroundTasks: boolean;
  soleRunningWorkflowRunTarget: unknown;
  runningBackgroundWorkCount: number;
  runningAgentCount: number;
  sessionId: string | null;
  effectiveSessionId: string | null;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  remoteSessionId: string | null | undefined;
  provider: ConversationComposerProps["provider"];
  snapshot: ConversationComposerProps["snapshot"];
  draftConfig: ConversationComposerProps["draftConfig"];
  composerDraft: ConversationComposerProps["composerDraft"];
  composerToolbarExtraAction: ConversationComposerProps["toolbarExtraAction"];
  composerNextPromptGhost: ConversationComposerProps["nextPromptGhost"];
  draftComposerHeader: ReactNode | undefined;
  draftComposerFooter: ReactNode | undefined;
  presetInsertRequest: ConversationComposerProps["externalTextInsertRequest"];
  composerTextInsertRequest: ConversationComposerProps["externalTextInsertRequest"];
  modelSelectionView: ConversationComposerProps["modelSelectionView"];
  modelSelectionState: ConversationComposerProps["modelSelectionState"];
  modelSelectionReload: ConversationComposerProps["modelSelectionReload"];
  attachmentPut: ConversationComposerProps["attachmentPut"];
  onRuntimeRestart: ConversationComposerProps["onRuntimeRestart"];
  onRuntimeLifecycle: ConversationComposerProps["onRuntimeLifecycle"];
  composerSubmissionReady: ConversationComposerProps["submissionReady"];
  updateComposerContent: ConversationComposerProps["updateComposerContent"];
  replaceComposerDraft: ConversationComposerProps["replaceComposerDraft"];
  createSubmissionFromComposer: ConversationComposerProps["createSubmissionFromComposer"];
  externalPlanSupported: ConversationComposerProps["externalPlanSupported"];
  blockingInteractionId: ConversationComposerProps["blockingRequestId"];
  composerRestoreRequest: ConversationComposerProps["composerRestoreRequest"];
  composerError: ConversationComposerProps["error"];
  onSetTaskMcpServerEnabled: ConversationComposerProps["onSetTaskMcpServerEnabled"];
  onPinDiagnostics: ConversationComposerProps["onPinDiagnostics"];
  onPinTestLog: ConversationComposerProps["onPinTestLog"];
  onSetContextLimit: ConversationComposerProps["onSetContextLimit"];
  onSetTaskFastMode: ConversationComposerProps["onSetTaskFastMode"];
  onSetTaskServiceTier: ConversationComposerProps["onSetTaskServiceTier"];
  onComposerInsertApplied: ConversationComposerProps["onExternalTextInsertApplied"];
  isLocalComposerCommand: ConversationComposerProps["isLocalCommand"];
  onLocalComposerCommand: ConversationComposerProps["onLocalCommand"];
  onSendText: ConversationComposerProps["onSendText"];
  onComposerDraftStateChange: ConversationComposerProps["onDraftStateChange"];
  onComposerRestoreApplied: ConversationComposerProps["onComposerRestoreApplied"];
  onStopFromButton: ConversationComposerProps["onStop"];
  stopRequested: ConversationComposerProps["stopRequested"];
  onSelectModel: ConversationComposerProps["onSelectModel"];
  onSelectThought: ConversationComposerProps["onSelectThought"];
  onSetAdvisorModel: NonNullable<ConversationComposerProps["onSetAdvisorModel"]>;
  onSetSubagentDelegation: NonNullable<ConversationComposerProps["onSetSubagentDelegation"]>;
  onSetTaskRouting: NonNullable<ConversationComposerProps["onSetTaskRouting"]>;
  onSwitchMode: ConversationComposerProps["onSwitchMode"];
  onOpenRunningBackgroundWorks: ConversationComposerProps["onOpenRunningBackgroundWorks"];
  onRecoverCustomModelSelection: ConversationComposerProps["onRecoverCustomModelSelection"];
  onSendCompressionCommand: ConversationComposerProps["onSendCompressionCommand"];
  onDismissComposerError: ConversationComposerProps["onDismissError"];
  onOpenModelSettings: ConversationComposerProps["onOpenModelSettings"];
  onOpenCodeViewer: ConversationComposerProps["onOpenCodeViewer"];
  selectionSideChat: boolean;
  appSlashCommands: ConversationComposerProps["appSlashCommands"];
  onDropTargetControllerChange: ConversationComposerProps["onDropTargetControllerChange"];
}

export function SessionPaneComposerNode(props: SessionPaneComposerNodeProps) {
  if (props.readOnly) return null;
  const {
    readOnly,
    isDraft,
    focused,
    activeQueueEdit,
    connecting,
    draftRuntimeRebuilding,
    queueEditActiveForCurrentComposer,
    canOpenBackgroundTasks,
    soleRunningWorkflowRunTarget,
    runningBackgroundWorkCount,
    runningAgentCount,
    sessionId,
    effectiveSessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    provider,
    snapshot,
    draftConfig,
    composerDraft,
    composerToolbarExtraAction,
    composerNextPromptGhost,
    draftComposerHeader,
    draftComposerFooter,
    presetInsertRequest,
    composerTextInsertRequest,
    modelSelectionView,
    modelSelectionState,
    modelSelectionReload,
    attachmentPut,
    onRuntimeRestart,
    onRuntimeLifecycle,
    composerSubmissionReady,
    updateComposerContent,
    replaceComposerDraft,
    createSubmissionFromComposer,
    externalPlanSupported,
    blockingInteractionId,
    composerRestoreRequest,
    composerError,
    onSetTaskMcpServerEnabled,
    onPinDiagnostics,
    onPinTestLog,
    onSetContextLimit,
    onSetTaskFastMode,
    onSetTaskServiceTier,
    onComposerInsertApplied,
    isLocalComposerCommand,
    onLocalComposerCommand,
    onSendText,
    onComposerDraftStateChange,
    onComposerRestoreApplied,
    onStopFromButton,
    stopRequested,
    onSelectModel,
    onSelectThought,
    onSetAdvisorModel,
    onSetSubagentDelegation,
    onSetTaskRouting,
    onSwitchMode,
    onOpenRunningBackgroundWorks,
    onRecoverCustomModelSelection,
    onSendCompressionCommand,
    onDismissComposerError,
    onOpenModelSettings,
    onOpenCodeViewer,
    selectionSideChat,
    appSlashCommands,
    onDropTargetControllerChange,
  } = props;
  const draftPhase = sessionId && snapshot && snapshot.control.phase !== "draft";
  return (
    <ConversationComposer
      key="conversation-composer"
      toolbarExtraAction={composerToolbarExtraAction}
      externalPlanSupported={externalPlanSupported}
      nextPromptGhost={composerNextPromptGhost}
      onSetTaskMcpServerEnabled={readOnly ? undefined : onSetTaskMcpServerEnabled}
      onPinDiagnostics={onPinDiagnostics}
      onPinTestLog={onPinTestLog}
      onSetContextLimit={readOnly ? undefined : onSetContextLimit}
      onSetTaskFastMode={readOnly ? undefined : onSetTaskFastMode}
      onSetTaskServiceTier={readOnly ? undefined : onSetTaskServiceTier}
      snapshot={snapshot}
      sessionId={sessionId}
      skillCatalogSessionId={effectiveSessionId}
      draftMode={isDraft}
      draftConfig={draftConfig}
      composerDraft={composerDraft}
      replaceComposerDraft={replaceComposerDraft}
      submissionReady={composerSubmissionReady}
      updateComposerContent={updateComposerContent}
      createSubmissionFromComposer={createSubmissionFromComposer}
      contextHeader={isDraft ? draftComposerHeader : undefined}
      footerContent={isDraft ? draftComposerFooter : undefined}
      centered={isDraft}
      blockingRequestId={blockingInteractionId}
      listenAddToChatEvents={focused && !activeQueueEdit}
      externalTextInsertRequest={
        presetInsertRequest ?? (focused && sessionId === null ? composerTextInsertRequest : null)
      }
      onExternalTextInsertApplied={onComposerInsertApplied}
      autoFocusEnabled={focused && !activeQueueEdit}
      disabled={
        connecting ||
        draftRuntimeRebuilding ||
        queueEditActiveForCurrentComposer ||
        Boolean(activeQueueEdit)
      }
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
      remoteSessionId={remoteSessionId ?? undefined}
      modelSelectionView={modelSelectionView}
      modelSelectionState={modelSelectionState}
      modelSelectionReload={modelSelectionReload}
      attachmentSessionId={effectiveSessionId}
      attachmentPut={attachmentPut}
      onRuntimeRestart={onRuntimeRestart}
      onRuntimeLifecycle={onRuntimeLifecycle}
      provider={provider}
      isLocalCommand={isLocalComposerCommand}
      onLocalCommand={onLocalComposerCommand}
      onSendText={onSendText}
      onDraftStateChange={onComposerDraftStateChange}
      composerRestoreRequest={composerRestoreRequest}
      onComposerRestoreApplied={onComposerRestoreApplied}
      onStop={onStopFromButton}
      stopRequested={stopRequested}
      onSelectModel={onSelectModel}
      onSelectThought={onSelectThought}
      onSetAdvisorModel={draftPhase ? onSetAdvisorModel : undefined}
      onSetSubagentDelegation={draftPhase ? onSetSubagentDelegation : undefined}
      onSetTaskRouting={draftPhase ? onSetTaskRouting : undefined}
      onSwitchMode={onSwitchMode}
      onOpenRunningBackgroundWorks={
        sessionId && runningBackgroundWorkCount > 0 ? onOpenRunningBackgroundWorks : undefined
      }
      backgroundWorkOpenTarget={
        soleRunningWorkflowRunTarget
          ? "workflow-run"
          : canOpenBackgroundTasks
            ? "background-tasks"
            : "panel"
      }
      runningSubagentCount={runningAgentCount}
      onRecoverCustomModelSelection={onRecoverCustomModelSelection}
      onSendCompressionCommand={onSendCompressionCommand}
      error={composerError}
      onDismissError={onDismissComposerError}
      onOpenModelSettings={onOpenModelSettings}
      onOpenCodeViewer={onOpenCodeViewer}
      suppressGoalCommands={selectionSideChat}
      appSlashCommands={appSlashCommands}
      onDropTargetControllerChange={onDropTargetControllerChange}
    />
  );
}
