// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Turn actions (fork/edit/retry/regenerate), queue editing/reordering/send-now,
// config CAS, followup-mode sync, and model/thought/compression controls for
// SessionPane (row 3494).

import {
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from "react";
import type { GitChangeSourceId, OrvletProvider } from "@orvlet/shared";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { useComposerEditMode } from "@/composer-edit-mode/useComposerEditMode.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import type { useServices } from "@/hooks/useServices.js";
import type { useSettings } from "@/hooks/useSettingService.js";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import {
  FORK_SESSION_EVENT,
  resolveLatestForkTarget,
  type ForkSessionDetail,
} from "@/lib/taskQuickActionEvents.js";
import type { OpenScopedSubagentDirectorySideTabRequest } from "@/lib/workspaceSidePane.js";
import { addTaskWorkbenchActionListener } from "@/task-context/taskWorkbenchActions.js";
import type { ComposerRestoreRequest } from "@/v4/ConversationComposer.js";
import { V4_PRIMARY_PANE_ID } from "@/v4/paneLayoutTree.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import type { V4VisibleSlashCommand } from "@/v4/slashCommands.js";
import { useComposerModelHandoff } from "../useComposerModelHandoff.js";
import { resolveActiveQueueEdit } from "../activeQueueEdit.js";
import { useSessionPaneDispatchConfigCas } from "../useSessionPaneDispatchConfigCas.js";
import { useSessionPaneDispatchRetryTurn } from "../useSessionPaneDispatchRetryTurn.js";
import { useSessionPaneEnsureDraftPrewarmConfigBeforeSend } from "../useSessionPaneEnsureDraftPrewarmConfigBeforeSend.js";
import { useSessionPaneHandleDeleteQueueItem } from "../useSessionPaneHandleDeleteQueueItem.js";
import { useSessionPaneHandleEdit } from "../useSessionPaneHandleEdit.js";
import { useSessionPaneHandleFork } from "../useSessionPaneHandleFork.js";
import {
  useSessionPaneHandleRecoverCustomModelSelection,
  type SessionPaneHandleRecoverCustomModelSelectionInput,
} from "../useSessionPaneHandleRecoverCustomModelSelection.js";
import { useSessionPaneHandleRegenerate } from "../useSessionPaneHandleRegenerate.js";
import { useSessionPaneHandleReorderQueueItem } from "../useSessionPaneHandleReorderQueueItem.js";
import { useSessionPaneHandleResumeQueue } from "../useSessionPaneHandleResumeQueue.js";
import { useSessionPaneHandleRetry } from "../useSessionPaneHandleRetry.js";
import { useSessionPaneHandleReturnCanceledQueueItem } from "../useSessionPaneHandleReturnCanceledQueueItem.js";
import { useSessionPaneHandleSelectModel } from "../useSessionPaneHandleSelectModel.js";
import { useSessionPaneHandleSelectModelFromHandoff } from "../useSessionPaneHandleSelectModelFromHandoff.js";
import { useSessionPaneHandleSelectThought } from "../useSessionPaneHandleSelectThought.js";
import { useSessionPaneHandleSendCompressionCommand } from "../useSessionPaneHandleSendCompressionCommand.js";
import { useSessionPaneHandleSendQueuedNow } from "../useSessionPaneHandleSendQueuedNow.js";
import { useSessionPaneRemoveQueueItem } from "../useSessionPaneRemoveQueueItem.js";
import type {
  SessionPaneConfigCommandBarrier,
  SessionPaneDispatchCommand,
  SessionPaneDraftConfig,
  SessionPaneDraftConfigControl,
  SessionPaneFollowupMode,
  SessionPaneModelSelectionView,
  SessionPanePrewarmBindingLike,
} from "./types.js";

type ServicesShape = ReturnType<typeof useServices>;
type SharedSettingsShape = ReturnType<typeof useSettings>["settings"];

export interface SessionPaneQueueEditOperation {
  queueItemId: string;
  sessionId: string;
  workspaceKey: string;
}

export interface SessionPaneQueueAndTurnActionsInput {
  paneId: string;
  sessionId: string | null;
  sessionLeaseReady: boolean;
  lease: SessionLease | null;
  prewarmSessionId: string | null;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  remoteSessionId: string | null | undefined;
  workspaceKey: string;
  provider: OrvletProvider | undefined;
  readOnly: boolean;
  selectionSideChat: boolean;
  snapshot: ConversationSnapshot | null;
  snapshotRef: RefObject<ConversationSnapshot | null>;
  snapshotSessionId: string | null;
  snapshotFollowupMode: string | null;
  snapshotRevision: number | null;
  appFollowupMode: SessionPaneFollowupMode;
  draftConfig: SessionPaneDraftConfig;
  draftConfigRef: RefObject<SessionPaneDraftConfig>;
  modelSelectionView: SessionPaneModelSelectionView;
  reloadModelSelection: () => void;
  prewarmBindingRef: RefObject<SessionPanePrewarmBindingLike | null>;
  ensureDraftPrewarmConfigBeforeSendRef: MutableRefObject<(targetSessionId: string) => Promise<void>>;
  sendCompressionCommandRef: MutableRefObject<(command: "/compact" | "/clear") => void>;
  queueEditOperationRef: RefObject<SessionPaneQueueEditOperation | null>;
  setQueueEditOperation: Dispatch<SetStateAction<SessionPaneQueueEditOperation | null>>;
  clearQueueEditOperation: (queueItemId?: string) => void;
  composerDraftStateRef: RefObject<{ hasContent: boolean; busy: boolean }>;
  composerBindingRef: RefObject<{ sessionId: string | null; workspaceKey: string }>;
  setComposerRestoreRequest: Dispatch<SetStateAction<ComposerRestoreRequest | null>>;
  nextComposerRestoreRequestIdRef: MutableRefObject<number>;
  configCommandBarrier: SessionPaneConfigCommandBarrier;
  sharedSettings: SharedSettingsShape;
  intl: IntlInstance;
  orvletSessionService: ServicesShape["orvletSessionService"];
  orvletTaskService: ServicesShape["orvletTaskService"];
  gitWorktreeReviewSourceId: GitChangeSourceId | null | undefined;
  onOpenGitReview: ((sourceId?: GitChangeSourceId) => void) | undefined;
  onOpenSubagentDirectory:
    | ((request: OpenScopedSubagentDirectorySideTabRequest) => void)
    | undefined;
  handleOpenSubagentDirectory: (request: { parentSessionId: string }) => void;
  onSessionCreated: ((sessionId: string) => void) | undefined;
  handleDraftSelectModel: SessionPaneDraftConfigControl["handleDraftSelectModel"];
  handleDraftSelectThought: SessionPaneDraftConfigControl["handleDraftSelectThought"];
  showModelChangeNotice: SessionPaneHandleRecoverCustomModelSelectionInput["showModelChangeNotice"];
  dispatchCommand: SessionPaneDispatchCommand;
  dispatchSlashCommand: (
    command: V4VisibleSlashCommand,
    targetSessionId: string,
    baseRevision: number | undefined,
    heldQueueDisposition:
      | "clearQueueAndSend"
      | "keepQueueAndSend"
      | "resumeQueueAndSend"
      | undefined,
  ) => Promise<boolean | "confirmationRequired">;
  focusTimelineToLatest: () => void;
}

export function useSessionPaneQueueAndTurnActions(input: SessionPaneQueueAndTurnActionsInput) {
  const {
    sessionId,
    sessionLeaseReady,
    lease,
    prewarmSessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    readOnly,
    selectionSideChat,
    snapshot,
    snapshotRef,
    appFollowupMode,
    draftConfigRef,
    modelSelectionView,
    configCommandBarrier,
    intl,
    dispatchCommand,
  } = input;

  const { handleFork } = useSessionPaneHandleFork({
    snapshotRef,
    sessionId,
    dispatchCommand,
    intl,
    onSessionCreated: input.onSessionCreated,
  });

  useEffect(() => {
    if (!sessionId || !sessionLeaseReady) return;
    return addTaskWorkbenchActionListener(
      { sessionId, workspacePath, workspaceIdentity, remoteSessionId },
      (action) => {
        if (action === "review" && input.onOpenGitReview) {
          input.onOpenGitReview(input.gitWorktreeReviewSourceId ?? undefined);
          return true;
        }
        if (action === "subagents" && input.onOpenSubagentDirectory) {
          input.handleOpenSubagentDirectory({ parentSessionId: sessionId });
          return true;
        }
        if (action === "fork" && !readOnly && !selectionSideChat) {
          const target = resolveLatestForkTarget(snapshotRef.current?.rows.window ?? []);
          if (!target) return false;
          handleFork(target);
          return true;
        }
        return false;
      },
    );
  }, [
    input.gitWorktreeReviewSourceId,
    handleFork,
    input.handleOpenSubagentDirectory,
    input.onOpenGitReview,
    input.onOpenSubagentDirectory,
    readOnly,
    remoteSessionId,
    selectionSideChat,
    sessionId,
    sessionLeaseReady,
    snapshotRef,
    workspaceIdentity,
    workspacePath,
  ]);

  useEffect(() => {
    if (!sessionId) return;
    const handleForkSession = (event: Event) => {
      const detail = (event as CustomEvent<ForkSessionDetail>).detail;
      if (detail?.taskId !== sessionId || event.defaultPrevented) return;
      const target = resolveLatestForkTarget(snapshotRef.current?.rows.window ?? []);
      if (!target) return;
      event.preventDefault();
      handleFork(target);
    };
    window.addEventListener(FORK_SESSION_EVENT, handleForkSession);
    return () => window.removeEventListener(FORK_SESSION_EVENT, handleForkSession);
  }, [handleFork, sessionId, snapshotRef]);

  const { handleEdit } = useSessionPaneHandleEdit({ snapshotRef, sessionId, dispatchCommand, intl });
  const { dispatchRetryTurn } = useSessionPaneDispatchRetryTurn({
    snapshotRef,
    sessionId,
    dispatchCommand,
  });
  const { handleRetry } = useSessionPaneHandleRetry({ dispatchRetryTurn });
  const { removeQueueItem } = useSessionPaneRemoveQueueItem({
    snapshotRef,
    sessionId,
    dispatchCommand,
  });

  const queueEditor = useComposerEditMode({
    sessionId: !readOnly && (lease === null || sessionLeaseReady) ? sessionId : null,
    workspaceKey,
    snapshot,
    snapshotRef,
    readCurrentDraftConfig: () => ({}),
    dispatchCommand: (type, payload, target) =>
      dispatchCommand(
        type,
        payload,
        target,
        type === "lockQueueItemEdit" ? snapshotRef.current?.revision : undefined,
      ),
  });
  const { activeQueueEdit } = resolveActiveQueueEdit({ queueEditor });
  const handleEditQueueItem = (queueItemId: string) => {
    if (readOnly || input.queueEditOperationRef.current) return;
    if (activeQueueEdit) {
      queueEditor.requestEditFocus();
      return;
    }
    void queueEditor.beginQueueItemEdit(queueItemId);
  };

  const { handleReturnCanceledQueueItem } = useSessionPaneHandleReturnCanceledQueueItem({
    snapshotRef,
    sessionId,
    workspaceKey,
    queueEditOperationRef: input.queueEditOperationRef,
    setQueueEditOperation: input.setQueueEditOperation,
    composerDraftStateRef: input.composerDraftStateRef,
    composerBindingRef: input.composerBindingRef,
    dispatchCommand,
    intl,
    clearQueueEditOperation: input.clearQueueEditOperation,
    setComposerRestoreRequest: input.setComposerRestoreRequest,
    nextComposerRestoreRequestIdRef: input.nextComposerRestoreRequestIdRef,
  });
  const { handleDeleteQueueItem } = useSessionPaneHandleDeleteQueueItem({
    composerDraftStateRef: input.composerDraftStateRef,
    handleReturnCanceledQueueItem,
    removeQueueItem,
  });
  const { handleSendQueuedNow } = useSessionPaneHandleSendQueuedNow({
    snapshotRef,
    sessionId,
    dispatchCommand,
    focusTimelineToLatest: input.focusTimelineToLatest,
    sendNowMode: input.sharedSettings?.orvletSendNowMode,
  });
  const { handleReorderQueueItem } = useSessionPaneHandleReorderQueueItem({
    snapshotRef,
    sessionId,
    dispatchCommand,
  });

  const { dispatchConfigCas } = useSessionPaneDispatchConfigCas({
    dispatchCommand,
    sessionId,
    snapshotRef,
    prewarmBindingRef: input.prewarmBindingRef,
  });
  const { handleResumeQueue } = useSessionPaneHandleResumeQueue({
    snapshotRef,
    sessionId,
    dispatchConfigCas,
  });
  const { ensureDraftPrewarmConfigBeforeSend } =
    useSessionPaneEnsureDraftPrewarmConfigBeforeSend({
      draftConfigRef,
      appFollowupMode,
      snapshotRef,
      dispatchConfigCas,
      dispatchCommand,
    });
  input.ensureDraftPrewarmConfigBeforeSendRef.current = ensureDraftPrewarmConfigBeforeSend;

  const followupModeSyncKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const targetSessionId = sessionId ?? prewarmSessionId;
    if (!targetSessionId || !appFollowupMode || input.snapshotRevision === null) return;
    if (input.snapshotSessionId !== targetSessionId) return;
    if (input.snapshotFollowupMode === appFollowupMode) {
      followupModeSyncKeyRef.current = `${targetSessionId}:${appFollowupMode}:synced`;
      return;
    }
    const syncKey = `${targetSessionId}:${appFollowupMode}:${input.snapshotRevision}`;
    if (followupModeSyncKeyRef.current === syncKey) return;
    followupModeSyncKeyRef.current = syncKey;
    void configCommandBarrier.enqueue(() =>
      dispatchConfigCas("setFollowupMode", { mode: appFollowupMode }),
    );
  }, [
    appFollowupMode,
    configCommandBarrier,
    dispatchConfigCas,
    prewarmSessionId,
    sessionId,
    input.snapshotFollowupMode,
    input.snapshotRevision,
    input.snapshotSessionId,
  ]);

  const confirmModelSwitch = useConfirmDialog();
  const { handleSelectModel } = useSessionPaneHandleSelectModel({
    draftConfigRef,
    snapshotRef,
    modelSelectionView,
    handleDraftSelectModel: input.handleDraftSelectModel,
    confirmModelSwitch,
  });
  const { handleSelectModelFromHandoff } = useSessionPaneHandleSelectModelFromHandoff({
    handleSelectModel,
  });
  const { handleSelectThought } = useSessionPaneHandleSelectThought({
    handleDraftSelectThought: input.handleDraftSelectThought,
  });
  useComposerModelHandoff({
    enabled: input.paneId === V4_PRIMARY_PANE_ID,
    workspacePath,
    workspaceIdentity,
    isDraft: sessionId === null,
    view: modelSelectionView,
    reloadModelSelection: input.reloadModelSelection,
    select: handleSelectModelFromHandoff,
    selectThought: handleSelectThought,
    currentSelection: input.draftConfig.modelSelection ?? null,
  });

  const { handleRegenerate } = useSessionPaneHandleRegenerate({
    snapshotRef,
    handleDraftSelectModel: input.handleDraftSelectModel,
    modelSelectionView,
    configCommandBarrier,
    dispatchConfigCas,
    dispatchRetryTurn,
    handleRetry,
  });
  const { handleRecoverCustomModelSelection } = useSessionPaneHandleRecoverCustomModelSelection({
    provider: input.provider,
    modelSelectionView,
    sessionId,
    showModelChangeNotice: input.showModelChangeNotice,
    workspaceIdentity,
    workspacePath,
    orvletSessionService: input.orvletSessionService,
    orvletTaskService: input.orvletTaskService,
    handleDraftSelectModel: input.handleDraftSelectModel,
  });
  const { handleSendCompressionCommand } = useSessionPaneHandleSendCompressionCommand({
    snapshotRef,
    sessionId,
    dispatchSlashCommand: input.dispatchSlashCommand,
  });
  input.sendCompressionCommandRef.current = handleSendCompressionCommand;

  return {
    handleFork,
    handleEdit,
    queueEditor,
    activeQueueEdit,
    handleEditQueueItem,
    handleDeleteQueueItem,
    handleSendQueuedNow,
    handleReorderQueueItem,
    dispatchConfigCas,
    handleResumeQueue,
    handleSelectModel,
    handleSelectThought,
    handleRegenerate,
    handleRecoverCustomModelSelection,
    handleSendCompressionCommand,
  };
}
