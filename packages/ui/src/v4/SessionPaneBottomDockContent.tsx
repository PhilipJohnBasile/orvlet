// Row 3494 (specs/sessionpane-decomposition-row3494.md): JSX section split.
// The bottom-dock content rendered below the timeline (banners, queue panel,
// interaction dialogs, voice panels, context pins and the composer), extracted
// verbatim. Pure render helper: no hooks, all state stays in SessionPane.
import type { Dispatch, MutableRefObject, ReactNode, RefObject, SetStateAction } from "react";
import type { OrvletProvider } from "@orvlet/shared";
import type { TestRunSnapshot } from "@orvlet/shared/debug-workbench";
import { isUsageLimitFailure } from "@orvlet/shared/task-loops";
import type {
  CommandAck,
  CommandType,
  ConversationSnapshot,
  QueueItem,
  QueueState,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { useSettings } from "@/hooks/useSettingService.js";
import { createContextPinId, type ContextPin } from "@/composer-pins/contextPins.js";
import { ContextPinBar } from "@/composer-pins/ContextPinBar.js";
import { CollabSessionBar, type CollabCommandInput } from "@/collab/CollabSessionBar.js";
import { QueueEditComposer } from "@/composer-edit-mode/QueueEditComposer.js";
import type { ComposerEditModeHandle } from "@/composer-edit-mode/useComposerEditMode.js";
import { AutomaticDecisionsList } from "@/v4/AutomaticDecisionsList.js";
import { ConversationQueuePanel } from "@/v4/ConversationQueuePanel.js";
import { NextPromptSuggestionChip } from "@/v4/composer/NextPromptSuggestion.js";
import type { ComposerRestoreRequest } from "@/v4/ConversationComposer.js";
import { AgentRuntimeStartBlockedBanner } from "@/v4/AgentRuntimeStartBlockedBanner.js";
import { ImportSyncBanner } from "@/v4/ImportSyncBanner.js";
import { InterruptedTurnBanner } from "@/v4/InterruptedTurnBanner.js";
import { PluginLoadFailureNotices } from "@/v4/PluginLoadFailureNotices.js";
import { ProjectOverviewDock } from "@/project-overview/ProjectOverviewDock.js";
import { PendingCommandRecoveryBanner } from "@/v4/PendingCommandRecoveryBanner.js";
import { ResumeAtResetBanner } from "@/v4/ResumeAtReset.js";
import { SessionContextMeterStrip } from "@/v4/SessionContextMeterStrip.js";
import { StoppedRunContinueBanner } from "@/v4/StoppedRunContinueBanner.js";
import { TaskAssistDock } from "@/project-authoring/TaskAssistDock.js";
import { TaskVerificationNotice } from "@/v4/TaskVerificationNotice.js";
import { TranscriptSaveWarning } from "@/v4/TranscriptSaveWarning.js";
import { V4InteractionDialogs } from "@/v4/V4InteractionDialogs.js";
import { VoiceConversationPanel } from "@/v4/voice/VoiceConversationPanel.js";
import type { VoiceAvatarCharacterControls } from "@/v4/voice/useVoiceAvatarCharacter.js";
import type { VoiceConversationApi } from "@/v4/voice/useVoiceConversation.js";
import { WorkspaceHookPendingBanner } from "@/v4/WorkspaceHookPendingBanner.js";
import type { PendingCommandEntry } from "@/v4/pendingCommandRegistry.js";

export interface SessionPaneBottomDockContentProps {
  readonly readOnly: boolean;
  readonly sessionId: string | null;
  readonly snapshot: ConversationSnapshot | null;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly remoteSessionId?: string | null;
  readonly workspaceKey: string;
  readonly nextPromptSuggestion: { text: string; dismiss: () => void } | null;
  readonly setComposerRestoreRequest: Dispatch<SetStateAction<ComposerRestoreRequest | null>>;
  readonly nextComposerRestoreRequestIdRef: MutableRefObject<number>;
  readonly recoverableCommand: PendingCommandEntry | null;
  readonly handleResendPendingCommand: () => void;
  readonly handleDismissPendingRecovery: () => void;
  readonly interruptionCommandPending: boolean;
  readonly handleResumeInterruptedTurn: () => void;
  readonly handleDiscardInterruptedTurn: () => void;
  readonly handleRestoreInterruptedFiles: (target: "turnStart" | "undo") => void;
  readonly composerHasContent: boolean;
  readonly continuePending: boolean;
  readonly handleContinueStoppedRun: () => void;
  readonly latestFailureNoticeShows: boolean;
  readonly pendingGuideProjection: { pendingGuides: readonly QueueItem[]; visibleQueue: QueueState } | null;
  readonly handleDeleteQueueItem: (queueItemId: string) => void;
  readonly handleEditQueueItem: (queueItemId: string) => void;
  readonly activeQueueEdit: string | null | undefined;
  readonly queueEditor: ComposerEditModeHandle;
  readonly queueEditActiveForCurrentComposer: boolean;
  readonly queueEditOperation: { queueItemId: string; sessionId: string; workspaceKey: string } | null;
  readonly handleSendQueuedNow: (queueItemId: string) => void;
  readonly sharedSettings: ReturnType<typeof useSettings>["settings"];
  readonly queueCurrentModel: { providerId?: string; modelId?: string };
  readonly handleReorderQueueItem: (queueItemId: string, beforeQueueItemId: string | null) => void;
  readonly handleResumeQueue: () => Promise<void> | void;
  readonly provider?: OrvletProvider;
  readonly collabInput: CollabCommandInput;
  readonly voiceTaskCommandsHost: (active: boolean) => ReactNode;
  readonly voiceConversation: VoiceConversationApi;
  readonly voiceAvatar: { enabled: boolean; toggle: () => void };
  readonly voiceAvatarCharacter: VoiceAvatarCharacterControls;
  readonly sessionRecapCard: ReactNode;
  readonly contextPins: readonly ContextPin[];
  readonly latestTestRun: TestRunSnapshot | null;
  readonly connecting: boolean;
  readonly draftRuntimeRebuilding: boolean;
  readonly addContextPin: (pin: ContextPin) => void;
  readonly removeContextPin: (pinId: string) => void;
  readonly aiSuggestionNode: ReactNode;
  readonly snapshotRef: RefObject<ConversationSnapshot | null>;
  readonly dispatchCommand: (
    type: CommandType,
    payload: Record<string, unknown>,
    targetSessionId: string | null,
    baseRevision?: number,
    baseLogEpoch?: string,
  ) => Promise<CommandAck>;
  readonly composerNode: ReactNode;
  readonly taskLoopDialog: ReactNode;
}

export function SessionPaneBottomDockContent(props: SessionPaneBottomDockContentProps) {
  const { sessionId, snapshot } = props;
  if (props.readOnly) return null;
  return (
    <>
      {sessionId && snapshot?.control.phase !== "running" && snapshot?.control.phase !== "prewarming" ? (
        <TaskVerificationNotice snapshot={snapshot} />
      ) : null}
      {props.nextPromptSuggestion && sessionId ? (
        <NextPromptSuggestionChip
          text={props.nextPromptSuggestion.text}
          onDismiss={props.nextPromptSuggestion.dismiss}
          onUse={() => {
            props.nextPromptSuggestion!.dismiss();
            props.setComposerRestoreRequest({
              requestId: props.nextComposerRestoreRequestIdRef.current++,
              sessionId,
              workspaceKey: props.workspaceKey,
              inputKind: "sendText",
              text: props.nextPromptSuggestion!.text,
              attachments: [],
            });
          }}
        />
      ) : null}
      <AgentRuntimeStartBlockedBanner
        workspacePath={props.workspacePath}
        workspaceIdentity={props.workspaceIdentity}
      />
      {props.recoverableCommand ? (
        <PendingCommandRecoveryBanner
          entry={props.recoverableCommand}
          onResend={
            props.recoverableCommand.replay.kind === "input" ? props.handleResendPendingCommand : undefined
          }
          onDismiss={props.handleDismissPendingRecovery}
        />
      ) : null}
      {sessionId && snapshot?.importSync ? (
        <ImportSyncBanner importSync={snapshot.importSync} />
      ) : null}
      {sessionId && snapshot?.transcriptSave ? (
        <TranscriptSaveWarning transcriptSave={snapshot.transcriptSave} />
      ) : null}
      {sessionId && snapshot?.interruption && !snapshot.control.canStop ? (
        <InterruptedTurnBanner
          interruption={snapshot.interruption}
          busy={props.interruptionCommandPending}
          onResume={props.handleResumeInterruptedTurn}
          onDiscard={props.handleDiscardInterruptedTurn}
          onRestoreFiles={props.readOnly ? undefined : props.handleRestoreInterruptedFiles}
        />
      ) : null}
      {sessionId && snapshot && !props.readOnly && props.workspacePath ? (
        <ResumeAtResetBanner
          sessionId={sessionId}
          workspacePath={props.workspacePath}
          workspaceIdentity={props.workspaceIdentity}
          phase={snapshot.control.phase}
          lastError={snapshot.control.lastError}
          canStop={snapshot.control.canStop}
          canOffer={!props.composerHasContent && snapshot.queue.items.length === 0 && !snapshot.interruption}
          busy={props.continuePending}
          onContinue={props.handleContinueStoppedRun}
        />
      ) : null}
      {sessionId &&
      snapshot &&
      !props.readOnly &&
      !props.composerHasContent &&
      !snapshot.interruption &&
      !snapshot.control.canStop &&
      snapshot.queue.items.length === 0 &&
      !props.latestFailureNoticeShows &&
      !(snapshot.control.lastError && isUsageLimitFailure({ code: snapshot.control.lastError.code, error: snapshot.control.lastError.message })) &&
      (snapshot.control.phase === "completedInterrupted" || snapshot.control.phase === "error") ? (
        <StoppedRunContinueBanner
          failed={snapshot.control.phase === "error"}
          busy={props.continuePending}
          onContinue={props.handleContinueStoppedRun}
        />
      ) : null}
      {sessionId && snapshot?.workspaceHookAdmission ? (
        <WorkspaceHookPendingBanner
          sessionId={sessionId}
          workspacePath={props.workspacePath}
          workspaceIdentity={props.workspaceIdentity}
          admission={snapshot.workspaceHookAdmission}
        />
      ) : null}
      {sessionId && snapshot ? (
        <ConversationQueuePanel
          key="conversation-queue"
          queue={props.pendingGuideProjection?.visibleQueue ?? snapshot.queue}
          onDeleteItem={props.handleDeleteQueueItem}
          onEditItem={props.readOnly ? undefined : props.handleEditQueueItem}
          editingQueueItemId={props.activeQueueEdit}
          editorId={props.queueEditor.editorId}
          onFocusActiveEdit={props.queueEditor.requestEditFocus}
          pendingEditQueueItemId={
            props.queueEditActiveForCurrentComposer ? props.queueEditOperation?.queueItemId ?? props.queueEditor.pendingLockQueueItemId : props.queueEditor.pendingLockQueueItemId
          }
          onSendNow={props.handleSendQueuedNow}
          sendNowMode={props.sharedSettings?.orvletSendNowMode === "join" ? "join" : "interrupt"}
          currentModel={props.queueCurrentModel}
          onMoveItem={props.handleReorderQueueItem}
          onResume={props.handleResumeQueue}
        />
      ) : null}
      {/* v4 permissions/Asking for waiting only runtime interacting, and must be composer
          Shared timeline bottom dock;rendered in SessionPane The external layer will disappear from the main line width and push the lower half of the screen. */}
      {sessionId && snapshot ? (
        <V4InteractionDialogs
          key="conversation-interactions"
          sessionId={sessionId}
          workspacePath={props.workspacePath}
          workspaceIdentity={props.workspaceIdentity}
          remoteSessionId={props.remoteSessionId ?? undefined}
          provider={props.provider}
          snapshot={snapshot}
        />
      ) : null}
      {sessionId ? (
        // Recipe run status and skill suggestions for this task (specs/recipes.md, specs/skill-suggestions.md).
        <TaskAssistDock
          sessionId={sessionId}
          workspaceIdentity={props.workspaceIdentity}
          remoteSessionId={props.remoteSessionId ?? null}
        />
      ) : null}
      {sessionId ? (
        // The lead's Overview of its worker threads (ledger row 1837); nothing without worker threads.
        <ProjectOverviewDock
          leadTaskId={sessionId}
          workspacePath={props.workspacePath}
          {...(props.workspaceIdentity ? { workspaceIdentity: props.workspaceIdentity } : {})}
        />
      ) : null}
      {sessionId ? (
        // Row 2842: no plugin metadata read (and so no plugin agent process) before a session exists.
        <PluginLoadFailureNotices
          workspacePath={props.workspacePath}
          {...(props.workspaceIdentity ? { workspaceIdentity: props.workspaceIdentity } : {})}
          remoteSessionId={props.remoteSessionId ?? null}
        />
      ) : null}
      {props.readOnly ? null : <CollabSessionBar input={props.collabInput} />}
      {props.voiceTaskCommandsHost(props.voiceConversation.state.phase !== "off")}
      <VoiceConversationPanel
        state={props.voiceConversation.state}
        silentReplies={props.voiceConversation.silentReplies}
        route={props.voiceConversation.route}
        firstAudio={props.voiceConversation.firstAudio}
        jobNotes={props.voiceConversation.jobNotes}
        onStop={props.voiceConversation.stop}
        onDismiss={props.voiceConversation.dismiss}
        camera={props.voiceConversation.camera}
        avatar={{ source: props.voiceConversation.avatar, enabled: props.voiceAvatar.enabled, onToggle: props.voiceAvatar.toggle, character: props.voiceAvatarCharacter }}
      />
      {props.readOnly ? null : props.sessionRecapCard}
      {props.readOnly ? null : <AutomaticDecisionsList rows={snapshot?.rows.window} />}
      {props.readOnly ? (
        <SessionContextMeterStrip usage={snapshot?.usage?.contextWindow} />
      ) : (
        <>
          {props.sharedSettings?.appearancePreferences?.composerContext === true ? (
            <SessionContextMeterStrip usage={snapshot?.usage?.contextWindow} />
          ) : null}
          <ContextPinBar
            workspacePath={props.workspacePath}
            pins={props.contextPins}
            testRun={props.latestTestRun}
            disabled={props.connecting || props.draftRuntimeRebuilding}
            onPinDiagnostics={() => props.addContextPin({ id: createContextPinId(), kind: "diagnostics" })}
            onPinTestLog={() => {
              if (!props.latestTestRun) return;
              props.addContextPin({
                id: createContextPinId(),
                kind: "testLog",
                command: props.latestTestRun.command,
                output: props.latestTestRun.output,
              });
            }}
            onRemove={props.removeContextPin}
          />
          {props.aiSuggestionNode}
          {sessionId && props.activeQueueEdit ? (
            <QueueEditComposer
              key={props.queueEditor.activeScopeId}
              mode={props.queueEditor}
              snapshotRef={props.snapshotRef}
              sessionId={sessionId}
              workspacePath={props.workspacePath}
              workspaceIdentity={props.workspaceIdentity}
              remoteSessionId={props.remoteSessionId ?? undefined}
              dispatchCommand={props.dispatchCommand}
            />
          ) : null}
          {props.composerNode}
        </>
      )}
      {props.taskLoopDialog}
    </>
  );
}
