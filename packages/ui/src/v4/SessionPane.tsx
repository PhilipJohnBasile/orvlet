import { useSessionPaneAutoOpenAssistantPptx } from "./useSessionPaneAutoOpenAssistantPptx.js";
import { useSessionPaneDotFeedback } from "./useSessionPaneDotFeedback.js";
import { useSessionPaneDropTargetController } from "./useSessionPaneDropTargetController.js";
import { useSessionPaneClearQueueEditOperation } from "./useSessionPaneClearQueueEditOperation.js";
import { useSessionPaneHandleComposerRestoreApplied } from "./useSessionPaneHandleComposerRestoreApplied.js";
import { useSessionPaneHandleComposerDraftStateChange } from "./useSessionPaneHandleComposerDraftStateChange.js";
import { useSessionPaneReadOnlyDropTargetController } from "./useSessionPaneReadOnlyDropTargetController.js";
import { useSessionPaneConfigCommandBarrier } from "./useSessionPaneConfigCommandBarrier.js";
import { resolveMessageStreamDisplaySettings } from "./messageStreamDisplaySettings.js";
import { resolveSessionInteractionKeys } from "./sessionInteractionKeys.js";
import { resolvePrewarmSessionId } from "./prewarmSessionId.js";
import { resolveEffectiveSessionId } from "./effectiveSessionId.js";
import { resolveAnswerFollowUpApplied } from "./answerFollowUpApplied.js";
import { resolvePluginReferenceIconsEnabled } from "./pluginReferenceIconsEnabled.js";
import { resolveEffectiveDropTargetController } from "./effectiveDropTargetController.js";
import { resolveTerminalHandoffHeld } from "./terminalHandoffHeld.js";
import { resolveSessionLeaseReady } from "./sessionLeaseReady.js";
import { resolveWorkspaceKey } from "./workspaceKey.js";
import { resolveTimelineScrollMemoryKey } from "./timelineScrollMemoryKey.js";
import { resolveAnnotationTaskId } from "./annotationTaskId.js";
import { resolveTranscriptVerbose } from "./transcriptVerbose.js";
import { resolveReasoningDisplayValue } from "./reasoningDisplayValue.js";
import { resolveReasoningSummaryNote } from "./reasoningSummaryNote.js";
import { resolveSnapshotProjections } from "./snapshotProjections.js";
import { resolveExternalPlanSupported } from "./externalPlanSupported.js";
import {
  submissionConfigFromCommand,
} from "./sessionPaneHelpers.js";

export { TaskIncomingMessagesPanel } from "./TaskIncomingMessagesPanel.js";
import { useExternalAgentTaskOptions } from "./useExternalAgentTaskOptions.js";
import { useMcpAppToolCompletion } from "./useMcpAppToolCompletion.js";
import { requestNewCouncil } from "@/council/councilNavigation.js";
import { collectConversationExportEntries } from "@/lib/conversationExport.js";
import { ConversationBridgeDialog } from "@/conversation-bridge/ConversationBridgeDialog.js";
import {
  assertDesignImplementationDispatchScope,
} from "@orvlet/shared/design-canvas";
import type { SessionCreateSource } from "@orvlet/shared";
/* oxlint-disable eslint(max-lines) -- SessionPane owns the full per-pane command lifecycle (subscribe/send/stop/fork/edit/retry/queue/slash). Keeping it together preserves dispatchCommand/snapshotRef closure ownership despite the existing 693-line limit overrun. */
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useDotService } from "@/hooks/useDot.js";
import { useServices } from "@/hooks/useServices.js";
import { useSeenAcknowledgement } from "@/v4/useSeenAcknowledgement.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useSyncDefaultAgentProfile } from "@/v4/composer/useSyncDefaultAgentProfile.js";
import { useWorkspaceHomePath } from "@/hooks/useWorkspaceHomePath.js";

import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { AssistantPreviewCardsAutoOpenRequest } from "@/lib/assistantPreviewCards.js";
import { isProviderNotReadyError } from "@/lib/chatPrepareError.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import { captureComposerRecentSubmission } from "@/lib/composerRecent.js";
import {
  isSelectionSideChatBlocked,
  subscribeSelectionSideChatRuntime,
} from "@/lib/selectionSideChatRuntime.js";

import type { OpenAutomationsMain } from "@/lib/taskNavigationHistory.js";
import type {
  OpenBackgroundBashSideTabRequest,
  OpenScopedPlanDetailSideTabRequest,
  OpenScopedSubagentDirectorySideTabRequest,
  OpenScopedSubagentSideTabRequest,
  OpenScopedWorkflowActorSessionSideTabRequest,
  OpenScopedWorkflowArtifactSideTabRequest,
  OpenScopedWorkflowRunDirectorySideTabRequest,
  OpenScopedWorkflowRunSideTabRequest,
  OpenScopedWorkflowWorkspaceSideTabRequest,
  OpenSelectionSideChatRequest,
  SyncSubagentSessionTabsRequest,
} from "@/lib/workspaceSidePane.js";
import type { OrvletUiError } from "@/lib/orvletUiError.js";
import { logger } from "@/logger.js";
import { useOrvletStoreWithDefault } from "@/store/StoreProvider.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import {
  type ComposerRestoreRequest,
} from "@/v4/ConversationComposer.js";
import type { PaneWorkspaceBadge } from "@/v4/ConversationHeader.js";

import { useAnswerFollowUpTarget } from "@/v4/composer/useAnswerFollowUpTarget.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";
import {
  advanceAssistantPreviewPptxAutoOpenGate,
  createAssistantPreviewPptxAutoOpenGateState,
  resolveLatestCompletedAssistantPreviewTurn,
  type AssistantPreviewPptxAutoOpenTarget,
} from "@/v4/assistantPreviewPptxAutoOpen.js";
import { recordV4CommandAck } from "@/v4/commandAckObservability.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import type { ConversationDropTargetController } from "@/v4/composer/conversationDropTarget.js";
import { useDraftRuntimeRebuildGate } from "@/v4/composer/useDraftRuntimeRebuildGate.js";
import { useDraftSessionPrewarm } from "@/v4/composer/useDraftSessionPrewarm.js";
import type {
  ChatSearchResultHighlightRequest,
  ChatViewSummaryPanelVariant,
  ConversationFindMatchState,
} from "@/v4/legacyChatViewTypes.js";

import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { useFileEditorSettings } from "@/lib/fileEditorSettings.js";
import {
  useNextPromptSuggestion,
} from "@/v4/composer/NextPromptSuggestion.js";
import { useCanvasAutoOpen } from "@/artifacts/useCanvasAutoOpen.js";
import { isLocalModelProvider } from "@/v4/composer/promptSuggestions.js";
import { useProviderSettingsServiceView } from "@/hooks/useProviderSettingsView.js";
import { isTemporaryDraft, useTemporaryChatStore } from "@/store/temporaryChatStore.js";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { readDraftAgentProfileId } from "@/store/draftAgentProfileStore.js";
import { readDraftPermissionProfile } from "@/store/draftPermissionProfileStore.js";
import { readDraftExternalAgent } from "@/store/draftExternalAgentStore.js";
import { useSessionTranscriptView } from "@/hooks/useSessionTranscriptView.js";
import { useSessionReasoningDisplay } from "@/hooks/useSessionReasoningDisplay.js";
import {
  useTerminalHandoffEntry,
  useTerminalHandoffService,
} from "@/terminal-handoff/useTerminalHandoff.js";
import { shouldResyncForStaleAuthority } from "@/v4/staleAuthorityRecovery.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";

import type {
  GitChangeSourceId,
  GitRepositorySummary,
  OrvletProvider,
  OrvletTaskChangeSummary,
} from "@orvlet/shared";
import {
  TID_V4_SESSION_PANE,
  testId,
} from "@orvlet/shared";
import type {
  CommandAck,
  CommandEnvelope,
  CommandType,
  ConversationSnapshot,
} from "@orvlet/shared/orvlet-protocol-v4";
import { SessionPaneConversationLayout } from "./SessionPaneConversationLayout.js";
import { SessionPaneTopChrome } from "./SessionPaneTopChrome.js";
import { SessionPaneAiSuggestionNode } from "./SessionPaneAiSuggestionNode.js";
import { SessionPaneComposerNode } from "./SessionPaneComposerNode.js";
import { SessionPaneBottomDockContent } from "./SessionPaneBottomDockContent.js";
import { SessionPaneBottomDock } from "./SessionPaneBottomDock.js";
import { useSessionPaneContextPinsController } from "./session-pane/useSessionPaneContextPinsController.js";
import { useSessionPaneDialogs } from "./session-pane/useSessionPaneDialogs.js";
import { useSessionPaneDraftController } from "./session-pane/useSessionPaneDraftController.js";
import { useSessionPaneExecutionControls } from "./session-pane/useSessionPaneExecutionControls.js";
import { useSessionPaneQueueAndTurnActions } from "./session-pane/useSessionPaneQueueAndTurnActions.js";
import { useSessionPaneRowContextController } from "./session-pane/useSessionPaneRowContextController.js";
import { useSessionPaneSendController } from "./session-pane/useSessionPaneSendController.js";
import { useSessionPaneSideNavigationAndSelection } from "./session-pane/useSessionPaneSideNavigationAndSelection.js";
import { useSessionPaneSlashAndAgentCommands } from "./session-pane/useSessionPaneSlashAndAgentCommands.js";
import { useSessionPaneStatusAndErrors } from "./session-pane/useSessionPaneStatusAndErrors.js";
import { useSessionPaneSubscriptionAndReconnect } from "./session-pane/useSessionPaneSubscriptionAndReconnect.js";
import { useSessionPaneTranscriptAndLoop } from "./session-pane/useSessionPaneTranscriptAndLoop.js";
import { useSessionPaneVoiceAndMeetingNotes } from "./session-pane/useSessionPaneVoiceAndMeetingNotes.js";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

export interface SessionPaneProps {
  paneId: string;
  /** Split workbench leaves reserve their empty-state space for the complete composer. */
  compactDraftLayout?: boolean;
  sessionId: string | null;
  rootSessionId?: string;
  /** subagent view on the right side: does not display composer/input, does not send commands for the editing line. */
  readOnly?: boolean;
  /** Exception to the view: allows the file summary to restore the workspace, but does not allow opening the session editor. */
  allowWorkspaceFileRewind?: boolean;
  /** Checkbox: keeps the normal composer/tools, but hides them and disables edit/retry/fork/goal. */
  selectionSideChat?: boolean;
  /** The main session fork action applies only to the currently active assistant child in the Side Pane. */
  activeSelectionSideChatSessionId?: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  /** Whether the pane runs inside the desktop app (not the Web / remote-control UI). */
  isDesktop?: boolean;
  provider?: OrvletProvider;
  onSessionCreated?: (sessionId: string) => void;
  /** deleteSession: deletes the current session and then returns the draft (a new draft for the shell). */
  onSessionDeleted?: () => void;
  /** When the hidden screen child no longer exists, the host removes the corresponding tab. */
  onSelectionSideChatUnavailable?: () => void;
  /**
   * Focus shortcuts (Esc stop) and add-to-chat events only come from the
   * focused pane. The single-pane consumer (V4ChatPane) lacks this by default.
   */
  focused?: boolean;
  /** New draft window on the right (when the number of leaves reaches the maximum, the host does not drop it). */
  onSplitRight?: () => void;
  /** Split a new draft window below. */
  onSplitDown?: () => void;
  /** Split below spanning the full workspace width (specs/desktop-windows.md). */
  onSplitDownFullWidth?: () => void;
  /** This pane's width as an open bottom pane; absent when not a bottom pane. */
  bottomSpan?: "full" | "local";
  onToggleBottomSpan?: () => void;
  /** Closing the window (only) primary pane Closed; Closed pane ≠ stoped session). */
  onClosePane?: () => void;
  /** Dragging this pane by its header grip; dropping it on another pane swaps them. */
  onPaneDragStart?: (event: DragEvent<HTMLElement>) => void;
  onPaneDragEnd?: () => void;
  onPanePointerDown?: (event: PointerEvent<HTMLElement>) => void;
  /** by trans workspace pane It is a symbol ( pane workspace ≠ shell current workspace The time is down). */
  workspaceBadge?: PaneWorkspaceBadge;
  /**
   * The draft composer The above contextHeader (m5: workspace Change the menu + Git The branch).
   * by app-shell The structure is dependent (dependent) workspaceTabs / The capacity of the shell layer, such as remote connection reboot);
   * non- primary pane Not to go down ( workspace The shift is a shell-level movement).
   */
  draftComposerHeader?: ReactNode;
  draftComposerFooter?: ReactNode;
  /** The main draft drop controller presented app shell The title bar; other pane Only in yourself surface of consumption. */
  onDropTargetControllerChange?: (controller: ConversationDropTargetController | null) => void;
  gitSummary?: GitRepositorySummary | null;
  gitDirtyFileCount?: number;
  gitWorktreeReviewSourceId?: GitChangeSourceId | null;
  gitWorktreeChangeSummary?: { added: number; removed: number } | null;
  activeTaskChangeSummary?: OrvletTaskChangeSummary | null;
  summaryPanelVariantOverride?: ChatViewSummaryPanelVariant | null;
  onSummaryPanelVariantOverrideChange?: (variant: ChatViewSummaryPanelVariant | null) => void;
  onRefreshGit?: () => void;
  onOpenGitReview?: (sourceId?: GitChangeSourceId) => void;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenAutomationsMain?: OpenAutomationsMain;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onAutoOpenAssistantPptx?: (request: AssistantPreviewCardsAutoOpenRequest) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
  onOpenBackgroundBash?: (request: OpenBackgroundBashSideTabRequest) => void;
  onOpenSubagentSession?: (request: OpenScopedSubagentSideTabRequest) => void;
  onOpenSubagentDirectory?: (request: OpenScopedSubagentDirectorySideTabRequest) => void;
  onSyncSubagentSessionTabs?: (request: SyncSubagentSessionTabsRequest) => void;
  onOpenSelectionSideChat?: (request: OpenSelectionSideChatRequest) => void;
  onOpenPlanDetail?: (request: OpenScopedPlanDetailSideTabRequest) => void;
  onOpenWorkflowRun?: (request: OpenScopedWorkflowRunSideTabRequest) => void;
  /** Product Notification chip → View all sizes tab. */
  onOpenWorkflowArtifact?: (request: OpenScopedWorkflowArtifactSideTabRequest) => void;
  onOpenWorkflowRunDirectory?: (request: OpenScopedWorkflowRunDirectorySideTabRequest) => void;
  /** Sub-agent tablets on the tool card → transcript tab; The same host processor with the detailed page agency. */
  onOpenWorkflowActorSession?: (request: OpenScopedWorkflowActorSessionSideTabRequest) => void;
  /** Screenshots on the tool card → The script transcript tab; The same host processor with the detailed page script line. */
  onOpenWorkflowWorkspace?: (request: OpenScopedWorkflowWorkspaceSideTabRequest) => void;
  conversationFindQuery?: string;
  conversationFindActiveIndex?: number;
  conversationFindNavigationRequestId?: number;
  onConversationFindMatchStateChange?: (state: ConversationFindMatchState) => void;
  searchResultHighlightRequest?: ChatSearchResultHighlightRequest | null;
  onSearchResultHighlightDone?: (requestId: number) => void;
}

/**
 * The Single pane Subscription: Subscription → rendering rows → composer sending / stop.
 *
 * React The performance ( vercel-react-best-practices):
 * - The components ( Header/Timeline/QueuePanel/InputControls/Composer/GoalBanner)The same memo;
 * - All callbacks use useCallback and **do not depend on high-frequency
 *   changing snapshots** — read snapshot/composer text via refs, keeping
 *   stable references during streaming growth, avoiding new function
 *   identities triggering memo subcomponents to re-render;
 * - Local entry of the model form state Dive to the corresponding subcomponent, not touching the whole when entering pane.
 */
export function SessionPane({
  paneId,
  compactDraftLayout = false,
  isDesktop,
  sessionId,
  rootSessionId,
  readOnly = false,
  allowWorkspaceFileRewind = false,
  selectionSideChat = false,
  activeSelectionSideChatSessionId = null,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  provider,
  onSessionCreated,
  onSelectionSideChatUnavailable,
  focused = true,
  onSplitRight,
  onSplitDown,
  onSplitDownFullWidth,
  bottomSpan,
  onToggleBottomSpan,
  onClosePane,
  onPaneDragStart,
  onPaneDragEnd,
  onPanePointerDown,
  workspaceBadge,
  draftComposerHeader,
  draftComposerFooter,
  onDropTargetControllerChange,
  gitSummary,
  gitDirtyFileCount,
  gitWorktreeReviewSourceId,
  gitWorktreeChangeSummary,
  activeTaskChangeSummary,
  summaryPanelVariantOverride,
  onSummaryPanelVariantOverrideChange,
  onRefreshGit,
  onOpenGitReview,
  onOpenBrowserUrl,
  onOpenAutomationsMain,
  onOpenCodeViewer,
  onAutoOpenAssistantPptx,
  onOpenFileLink,
  onOpenSubagentSession,
  onOpenBackgroundBash,
  onOpenSubagentDirectory,
  onSyncSubagentSessionTabs,
  onOpenSelectionSideChat,
  onOpenPlanDetail,
  onOpenWorkflowRun,
  onOpenWorkflowArtifact,
  onOpenWorkflowRunDirectory,
  onOpenWorkflowActorSession,
  onOpenWorkflowWorkspace,
  conversationFindQuery = "",
  conversationFindActiveIndex = -1,
  conversationFindNavigationRequestId = 0,
  onConversationFindMatchStateChange,
  searchResultHighlightRequest,
  onSearchResultHighlightDone,
}: SessionPaneProps) {
  const {
    layer,
    sendCommand,
    attachmentPut,
    attachmentRead,
    attachmentReadRange,
    onRuntimeRestart,
    onRuntimeLifecycle,
    fileChanges,
    fileRewindPreview,
  } = useV4Conversation();
  const platform = useOptionalPlatform();
  const baseServices = useServices();
  const dotService = useDotService();
  const {
    gitService,
    modelSelectionService,
    orvletAgentService,
    orvletSessionService,
    orvletTaskService,
    fileService,
    providerSettingsService,
    artifactService,
  } = useServices();
  const designOpener = useArtifactOpener();
  // Row 1664: next-prompt ghost text for a cloud provider needs its own opt-in.
  const providerSettingsRead = useProviderSettingsServiceView(providerSettingsService);
  const { intl, locale } = useOrvletIntl();
  const { saveDotFeedback } = useSessionPaneDotFeedback({ dotService });

  const workspaceHomePath = useWorkspaceHomePath({
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
  });
  // SessionPane It is targeted Workspace of ServiceProvider Inside, subscribe directly Host Service;
  // No more second analysis from the display component workspace/remote and router.
  const [lease, setLease] = useState<SessionLease | null>(null);
  // specs/terminal-handoff.md: while the terminal drives this task the pane holds no subscription and
  // shows the handoff panel instead of the conversation and composer.
  const terminalHandoffService = useTerminalHandoffService({
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    remoteSessionId: remoteSessionId ?? null,
  });
  const terminalHandoff = useTerminalHandoffEntry(
    terminalHandoffService,
    readOnly ? null : { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
    sessionId,
  );
  const { terminalHandoffHeld } = resolveTerminalHandoffHeld({ terminalHandoff });
  const terminalHandoffHeldRef = useRef(terminalHandoffHeld);
  terminalHandoffHeldRef.current = terminalHandoffHeld;
  const state = useConversationProjection(lease);
  const snapshot = state.snapshot;
  const { sessionLeaseReady } = resolveSessionLeaseReady({ lease, sessionId });
  const mobilePlanInteractionReconcileTimersRef = useRef(
    new Map<string, ReturnType<typeof setTimeout>>(),
  );
  useEffect(() => {
    const timers = mobilePlanInteractionReconcileTimersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, [lease, sessionId]);
  const { pluginReferenceIconsEnabled } = resolvePluginReferenceIconsEnabled({ state, sessionId, snapshot });
  // send_result The setup sign: User messages are actually drawn into the dialogue history. Orvlet does no optimistic rendering,
  // The bubble must wait for the projection to flow out userInput row It appeared, so ACK accepted It is not possible to complete the shipping.
  // Use useEffect, not a store subscription callback — the effect runs
  // after DOM commit, so the bubble is already on the screen.
  useEffect(() => {
    const rows = snapshot?.rows.window;
    if (!rows || rows.length === 0) return;
    // I can’t just get the last one userInput: The result line may be immediately followed by it to the end,
    // Only looking at the end will miss the user itself, mistaken render_timeout. supervisor side by
    // The rendering table O(1) Filter and history / Cut session reloading old row It will not be incorrect.
  }, [snapshot]);
  useMcpAppToolCompletion(snapshot?.rows.window);
  // A Canvas tool call opens its living document beside the chat even when the turn is collapsed
  // (specs/canvases.md, row 2708).
  useCanvasAutoOpen({
    rows: snapshot?.rows.window,
    taskId: sessionId,
    workspacePath,
    opener: designOpener,
  });
  const [sendSubmissionError, setSendSubmissionError] = useState<OrvletUiError | null>(null);
  const [dropTargetController, setDropTargetController] =
    useState<ConversationDropTargetController | null>(null);
  const { handleDropTargetControllerChange } = useSessionPaneDropTargetController({
    setDropTargetController,
    onDropTargetControllerChange,
  });
  const { readOnlyDropTargetController } = useSessionPaneReadOnlyDropTargetController();
  const { effectiveDropTargetController } = resolveEffectiveDropTargetController({ readOnly, readOnlyDropTargetController, dropTargetController });

  // The latest value of stable read ref Transmission, avoiding reversal dependence on high frequency changes snapshot/The text.
  const snapshotRef = useRef<ConversationSnapshot | null>(snapshot);
  // Automatic previews (row 1796): Settings → Appearance → File editor.
  const autoPreviewEnabled = useFileEditorSettings((state) => state.settings.autoPreviewGeneratedFiles);
  const autoOpenedAssistantPptxKeysRef = useRef<Set<string>>(new Set());
  const assistantPreviewPptxGateRef = useRef(createAssistantPreviewPptxAutoOpenGateState());
  const [assistantPreviewPptxAutoOpenTarget, setAssistantPreviewPptxAutoOpenTarget] =
    useState<AssistantPreviewPptxAutoOpenTarget | null>(null);
  snapshotRef.current = snapshot;
  const { handleAutoOpenAssistantPptx } = useSessionPaneAutoOpenAssistantPptx({
    onAutoOpenAssistantPptx,
    autoOpenedAssistantPptxKeysRef,
  });
  const composerDraftStateRef = useRef({ hasContent: false, busy: false });
  const [queueEditOperation, setQueueEditOperation] = useState<{
    queueItemId: string;
    sessionId: string;
    workspaceKey: string;
  } | null>(null);
  const queueEditOperationRef = useRef(queueEditOperation);
  queueEditOperationRef.current = queueEditOperation;
  const [composerRestoreRequest, setComposerRestoreRequest] =
    useState<ComposerRestoreRequest | null>(null);
  const nextComposerRestoreRequestIdRef = useRef(1);
  const timelineScrollToBottomRef = useRef<(() => void) | null>(null);
  const timelineScrollToQueryRef = useRef<
    ((target: { unitIndex: number; rowId: number }) => void) | null
  >(null);
  const conversationLayoutContainerRef = useRef<HTMLDivElement>(null);

  const { workspaceKey } = resolveWorkspaceKey({ workspaceIdentity, workspacePath });
  const {
    contextPins,
    latestTestRun,
    addContextPin,
    removeContextPin,
    expandPinnedContext,
    handlePinDiagnostics,
    handlePinTestLog,
  } = useSessionPaneContextPinsController({
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    fileService,
  });
  // Follow-up drafts from interactive answers (specs/intelligent-answers.md): this pane owns the
  // composer, so only it places an answer's editable draft, through the existing restore request.
  const answerFollowUpBlockedRef = useRef(false);
  const answerFollowUp = useAnswerFollowUpTarget({
    enabled: !readOnly,
    sessionId,
    workspaceKey,
    composerState: composerDraftStateRef,
    blocked: answerFollowUpBlockedRef,
    requestIds: nextComposerRestoreRequestIdRef,
    setRestoreRequest: setComposerRestoreRequest,
  });
  useEffect(() => {
    const scopeKey = `${workspaceKey}\u0000${sessionId ?? "draft"}`;
    const enabled = Boolean(onAutoOpenAssistantPptx && focused && sessionId && autoPreviewEnabled);
    const result = advanceAssistantPreviewPptxAutoOpenGate(assistantPreviewPptxGateRef.current, {
      enabled,
      scopeKey,
      logEpoch: snapshot?.logEpoch,
      phase: snapshot?.control.phase,
      completedTurn: resolveLatestCompletedAssistantPreviewTurn(snapshot?.rows.window ?? []),
    });
    assistantPreviewPptxGateRef.current = result.state;
    if (result.target !== undefined) {
      setAssistantPreviewPptxAutoOpenTarget(result.target);
    }
  }, [
    focused,
    onAutoOpenAssistantPptx,
    autoPreviewEnabled,
    sessionId,
    snapshot?.control.phase,
    snapshot?.logEpoch,
    snapshot?.rows.window,
    workspaceKey,
  ]);
  useEffect(() => {
    autoOpenedAssistantPptxKeysRef.current.clear();
  }, [sessionId, snapshot?.logEpoch, workspaceKey]);

  const {
    composerTextInsertRequest,
    draftExternalAgentChoice,
    draftExternalAgentChosen,
    temporaryDraft,
    temporarySession,
    temporaryDraftRef,
    handleExternalTextInsertApplied,
    draftAgentStartupAllowed,
    draftModelReadinessError,
    dismissDraftModelReadinessError,
    ensureDraftModelReadyForSend,
    markDraftProviderNotReady,
    composerDraft,
    modelSelectionRead,
    modelSelectionView,
    draftConfig,
    draftConfigRef,
    resolveInitialDraftConfig,
    handleDraftSelectModel,
    handleDraftSelectThought,
    handleDraftSwitchMode,
    handleDraftSetFastMode,
    handleDraftSetTaskServiceTier,
    captureAcceptedModelSelection,
    replaceComposerDraft,
    updateComposerContent,
    createSubmissionFromComposer,
    sessionAi,
    composerSubmissionReady,
    backgroundSendRef,
    handleDraftSessionCreated,
    prewarmInvalidationVersion,
  } = useSessionPaneDraftController({
    paneId,
    sessionId,
    workspacePath,
    workspaceIdentity,
    workspaceKey,
    provider,
    snapshot,
    modelSelectionService,
    intl,
    onSessionCreated,
  });

  const composerBindingRef = useRef({ sessionId, workspaceKey });
  composerBindingRef.current = { sessionId, workspaceKey };
  const { configCommandBarrier } = useSessionPaneConfigCommandBarrier();
  useSeenAcknowledgement({
    taskId: sessionId ?? null,
    workspacePath,
    workspaceIdentity: workspaceIdentity ?? undefined,
    paneFocused: focused,
    resultRendered:
      Boolean(snapshot) &&
      snapshot!.control.phase !== "running" &&
      snapshot!.control.phase !== "prewarming" &&
      snapshot!.rows.window.length > 0,
    taskService: orvletTaskService,
  });
  const { blockingInteractionId, selectionSideChatKey } = resolveSessionInteractionKeys({
    snapshot,
    sessionId,
    workspaceKey,
  });
  const selectionSideActionBlocked = useSyncExternalStore(
    subscribeSelectionSideChatRuntime,
    () =>
      activeSelectionSideChatSessionId
        ? isSelectionSideChatBlocked(activeSelectionSideChatSessionId)
        : false,
    () => false,
  );
  const { timelineScrollMemoryKey } = resolveTimelineScrollMemoryKey({
    workspacePath,
    workspaceIdentity,
    paneId,
    sessionId,
  });
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const { settings: sharedSettings } = useSettings();
  useSyncDefaultAgentProfile(sharedSettings?.defaultAgentProfileId);

  // Chapters, suggested tasks and transcript views of a saved task (specs/session-chapters.md,
  // specs/suggested-tasks.md, specs/transcript-views.md). Temporary chats keep nothing.
  const { annotationTaskId } = resolveAnnotationTaskId({ sessionId, temporarySession });
  const { view: transcriptView, setView: setTranscriptView } = useSessionTranscriptView({
    workspaceKey,
    taskId: annotationTaskId,
  });
  const { transcriptVerbose } = resolveTranscriptVerbose({ transcriptView });
  // specs/transcript-views.md "Reasoning display": the task's choice (or the setting) within the view.
  const { display: taskReasoningDisplay } = useSessionReasoningDisplay({
    workspaceKey,
    taskId: annotationTaskId,
  });
  const { reasoningDisplay } = resolveReasoningDisplayValue({ transcriptView, taskReasoningDisplay });
  const { reasoningSummaryNote } = resolveReasoningSummaryNote({ transcriptView });

  const {
    appFollowupMode,
    messageStreamShowReasoning,
    messageStreamShowTodos,
    toolGroupingExploreEnabled,
    toolGroupingTerminalEnabled,
    toolGroupingChangesEnabled,
  } = resolveMessageStreamDisplaySettings({ sharedSettings, transcriptVerbose, reasoningDisplay });
  const { snapshotSessionId, snapshotFollowupMode, snapshotRevision } = resolveSnapshotProjections({ snapshot });

  // Injection Models PermissionDialog: theme/codePreviewSettings In the host store,
  // Referred to Stability rowContext Send to memo The component ( MessageResponse/ToolCallBlocks).
  const theme = useOrvletStoreWithDefault((state) => state.theme, "system");
  const requestOnboardingDialog = useOrvletStoreWithDefault((state) => state.requestOnboardingDialog, () => undefined);
  const codePreviewSettings = useOrvletStoreWithDefault(
    (state) => state.codePreviewSettings,
    DEFAULT_CODE_PREVIEW_SETTINGS,
  );
  const dispatchCommand = useCallback(
    async (
      type: CommandType,
      payload: Record<string, unknown>,
      targetSessionId: string | null,
      baseRevision?: number,
      baseLogEpoch?: string,
      onEnvelopeCreated?: (envelope: CommandEnvelope) => void,
      sessionCreateSource?: SessionCreateSource,
    ): Promise<CommandAck> => {
      assertDesignImplementationDispatchScope(
        type,
        payload,
        targetSessionId
          ? {
              taskId: targetSessionId,
              workspacePath,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
              ...(remoteSessionId ? { remoteSessionId } : {}),
            }
          : null,
      );
      const submission = submissionConfigFromCommand(type, payload);
      // Only a task's first prompt sets the remembered new-task mode; a mode used inside an
      // existing task belongs to that task's tab (specs/composer-controls.md).
      const acceptRecent = submission?.modelSelection
        ? captureComposerRecentSubmission(workspacePath, { ...submission, modelSelection: submission.modelSelection }, workspaceIdentity, undefined, {
            recordMode: type === "createSession",
          })
        : undefined;
      const acceptSelection =
        submission?.modelSelection && (sessionId === null || targetSessionId === sessionId)
          ? captureAcceptedModelSelection(submission.modelSelection)
          : undefined;
      // Only a create issued from the temporary draft carries the flag; the draft version check keeps
      // ordinary New Task drafts from ever becoming temporary.
      const temporaryCreate =
        type === "createSession" &&
        isTemporaryDraft(
          useTemporaryChatStore.getState().draftVersionByWorkspaceKey,
          workspaceKey,
          useOrvletSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
            .draftFocusVersion,
        );
      // A createSession of this workspace's draft carries the chosen main-agent profile
      // (specs/agent-profiles.md); the prewarmed draft is rebuilt when the choice changes.
      // Profiles apply to the built-in agent only; an external agent task carries none.
      const draftAgentProfile =
        type === "createSession" &&
        !("agentProfile" in payload) &&
        !("agent" in payload) &&
        !readDraftExternalAgent(workspaceKey)
          ? readDraftAgentProfileId(workspaceKey)
          : undefined;
      // The draft's permission profile (specs/permission-profiles.md); built-in agent only.
      const draftPermissionProfile =
        type === "createSession" &&
        !("permissionProfile" in payload) &&
        !("agent" in payload) &&
        !readDraftExternalAgent(workspaceKey)
          ? readDraftPermissionProfile(workspaceKey)
          : undefined;
      const effectivePayload = {
        ...(payload as Record<string, unknown>),
        ...(temporaryCreate ? { temporary: true } : {}),
        ...(draftAgentProfile ? { agentProfile: draftAgentProfile } : {}),
        ...(draftPermissionProfile ? { permissionProfile: draftPermissionProfile } : {}),
      };
      const envelope = createCommandEnvelope({
        type,
        sessionId: targetSessionId,
        payload: effectivePayload as never,
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        ...(baseLogEpoch ? { baseLogEpoch } : {}),
      });
      onEnvelopeCreated?.(envelope);
      // It must be taken before the first: transport error/renderer refresh There are still clues to be quoted.
      const groupedDraftTask =
        type === "createSession"
          ? useOrvletSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
              .groupedDraftTask
          : null;
      pendingCommandRegistry.record(
        envelope,
        type === "createSession"
          ? {
              workspace: {
                workspacePath,
                ...(workspaceIdentity ? { workspaceIdentity } : {}),
              },
              ...(groupedDraftTask ? { groupedDraftTask } : {}),
              sessionCreateSource:
                sessionCreateSource ??
                useOrvletSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
                  .draftCreateSource,
            }
          : undefined,
      );
      if (lease?.store && type !== "createSession") {
        lease.store.markCommandPending({
          commandId: envelope.commandId,
          type: envelope.type,
          issuedAt: envelope.issuedAt,
        });
      }
      let ack: CommandAck;
      try {
        ack = await sendCommand(envelope);
      } catch (error) {
        if (lease?.store) {
          lease.store.settleCommand(envelope.commandId);
        }
        if (isProviderNotReadyError(error)) {
          // provider_not_ready in Host getClient The rejection of the pre-confidence, CLI It can’t be
          // admission. If it continues to retain renderer Restore the account, re-connect query It must be received unknown; Even though
          // unknown The account is silent now and should not leave ineffective recovery records for refusal to be certain.
          pendingCommandRegistry.settle(envelope.sessionId, envelope.commandId);
        }
        recordV4CommandAck({
          type,
          status: "transport-error",
          reasonCode: String(error),
          at: Date.now(),
        });
        throw error;
      }
      pendingCommandRegistry.applyAck(envelope, ack);
      if (ack.status === "accepted") {
        acceptSelection?.();
        acceptRecent?.();
      }
      if (temporaryCreate && ack.status === "accepted" && ack.result?.type === "createSession") {
        const temporarySessionId = ack.result.sessionId;
        useTemporaryChatStore.getState().addSession({
          sessionId: temporarySessionId,
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          discard: async () => {
            await sendCommand(
              createCommandEnvelope({
                type: "deleteSession",
                sessionId: temporarySessionId,
                payload: {} as never,
              }),
            );
          },
        });
      }
      if (
        lease?.store &&
        (type === "sendText" || type === "sendDesignImplementation") &&
        (ack.status === "accepted" || ack.status === "duplicate")
      ) {
        // ACK Only represented CLI admission; If your own conversation topic Then the silence, store watchdog
        // The same will be repeated after the deadline owned subscription Restore authority row/queue, not re-published command.
        lease.store.expectAcceptedInputProjection(envelope.commandId);
      }
      // Construction of production renderer The journal is closed ack Scripture in the limit of the deployment e2e/The site probe.
      recordV4CommandAck({
        type,
        status: ack.status,
        ...(ack.reasonCode ? { reasonCode: ack.reasonCode } : {}),
        revisionAtDecision: ack.revisionAtDecision,
        at: Date.now(),
      });
      if (shouldResyncForStaleAuthority(ack)) {
        // epoch/entity authority Only when it has changed optimistic overlay It will continue to be old
        // target Command; unified same-sub recovery It can be based on the same generations rowId/entityId Again the judgment.
        lease?.store?.recoverFromStaleAuthority();
      }
      // rejected/stale/failed If not settle, optimistic overlay will remain forever.
      if (
        lease?.store &&
        type !== "createSession" &&
        ack.status !== "accepted" &&
        ack.status !== "duplicate"
      ) {
        lease.store.settleCommand(envelope.commandId);
      }
      return ack;
    },
    [
      captureAcceptedModelSelection,
      lease,
      provider,
      remoteSessionId,
      sendCommand,
      sessionId,
      workspaceIdentity,
      workspaceKey,
      workspacePath,
    ],
  );

  const externalTaskOptions = useExternalAgentTaskOptions({ workspaceKey: JSON.stringify([workspaceKey, remoteSessionId]), sessionId, agentId: snapshot?.config.externalAgent?.id, dispatch: dispatchCommand });
  const { externalPlanSupported } = resolveExternalPlanSupported({ externalTaskOptions });

  const {
    conversationExportDialog,
    taskOutputsDialog,
    readOnlyShareDialog,
    publishConversationDialog,
    copyPickerDialog,
    handleFetchFileChanges,
    handlePreviewFileRewind,
    handleApplyFileRewind,
    branchDiffTarget,
    setBranchDiffTarget,
    editFromHereDialog,
    checkpointTreeDialog,
  } = useSessionPaneDialogs({
    sessionId,
    sessionLeaseReady,
    lease,
    snapshot,
    snapshotRef,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    readOnly,
    selectionSideChat,
    temporarySession,
    platform,
    baseServices,
    fileChanges,
    fileRewindPreview,
    onOpenCodeViewer,
    onOpenBrowserUrl,
    onSessionCreated,
    dispatchCommand,
  });

  const {
    handleNavigateToRow,
    handleOpenSubagentSession,
    handleOpenSubagentDirectory,
    handleOpenPlanDetail,
    handleOpenWorkflowRun,
    handleOpenWorkflowActorSession,
    handleOpenWorkflowWorkspace,
    handleOpenWorkflowArtifact,
    handleOpenWorkflowRunDirectoryFromPanel,
    endedWorkflowRunCount,
    workflowRunByToolCallId,
    workflowRunByRunId,
    workflowGraphByToolCallId,
    workflowDraftByToolCallId,
    workflowRunPendingQuestionsByRunId,
    handleOpenWorkflowRunFromPanel,
    handleAddSelectionToCurrentTask,
    handleQuoteSelectionInReply,
    handleCiteSelection,
    handleTranslateSelection,
    handleOpenSelectionSideConversation,
    handleOpenSelectionSideConversationWithPrompt,
    backgroundTasksRootSessionId,
    handleOpenBackgroundTasks,
    canOpenBackgroundTasks,
  } = useSessionPaneSideNavigationAndSelection({
    sessionId,
    rootSessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    locale,
    readOnly,
    selectionSideChat,
    focused,
    live: state.status === "live",
    snapshot,
    activeSelectionSideChatSessionId,
    selectionSideChatKey,
    blockingInteractionId,
    selectionSideActionBlocked,
    modelSelectionView,
    platform,
    orvletSessionService,
    onSessionCreated,
    onOpenBackgroundBash,
    onOpenSubagentSession,
    onOpenSubagentDirectory,
    onOpenSelectionSideChat,
    onOpenPlanDetail,
    onOpenWorkflowRun,
    onOpenWorkflowArtifact,
    onOpenWorkflowRunDirectory,
    onOpenWorkflowActorSession,
    onOpenWorkflowWorkspace,
    dispatchCommand,
  });

  const sendCompressionCommandRef = useRef<(command: "/compact" | "/clear") => void>(
    () => undefined,
  );
  const {
    cliSlashCommandNames,
    availableSelectionSideSlashCommandNames,
    sideAppSlashCommands,
    costDialogOpen,
    setCostDialogOpen,
    sessionInfoDialogOpen,
    setSessionInfoDialogOpen,
    resumeDialogOpen,
    setResumeDialogOpen,
    contextDialogOpen,
    setContextDialogOpen,
    doctorDialogOpen,
    setDoctorDialogOpen,
    costSlashCommandAvailable,
    sessionInfoSlashCommandAvailable,
    resumeSlashCommandAvailable,
    coreSlashCommands,
    presetInsertRequest,
    presetCommands,
    promptTemplateCommands,
    handleComposerInsertApplied,
    sessionRecap,
    handleCouncilSlashCommand,
    isLocalComposerCommand,
    handleLocalComposerCommand,
    openLastModelRequest,
    openProviderRateLimits,
    continuationCommands,
    handoffGitService,
    handoffFileService,
    applyComposerModeRef,
    taskLoopCommands,
    learnCommand,
    phoneControlCommand,
    collabInput,
    collabCommands,
    reviewSlashCommands,
    pluginPanelCommands,
    voiceToggleRef,
    appSlashCommands,
    agentCatalog,
    taskOptionsServerTask,
    dedicatedTaskOptionsAgent,
    switchTaskAgent,
    agentSwitchCommands,
    aiSuggestionUsage,
    aiSuggestionHidden,
    setAiSuggestionHidden,
  } = useSessionPaneSlashAndAgentCommands({
    sessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    isDesktop,
    readOnly,
    selectionSideChat,
    focused,
    temporarySession,
    snapshot,
    snapshotRef,
    sessionAi,
    draftExternalAgentChoice,
    composerDraftText: composerDraft?.text ?? "",
    contextPinCount: contextPins.length,
    intl,
    platform,
    orvletTaskService,
    openSettingsTab,
    requestOnboardingDialog,
    onOpenGitReview,
    onOpenSelectionSideChat,
    handleOpenSelectionSideConversation,
    handleExternalTextInsertApplied,
    dispatchCommand,
    sendCompressionCommandRef,
  });

  const prewarmBindingRefForHandlers = useRef<{ sessionId?: string | null } | null | undefined>(
    undefined,
  );
  const sendTextRef = useRef<((text: string) => Promise<unknown>) | null>(null);
  const {
    handleCancelBackgroundWork,
    handleSetTaskMcpServerEnabled,
    handleSetContextLimit,
    handleSetTaskFastMode,
    handleSetTaskServiceTier,
    queueCurrentModel,
    rowContext,
  } = useSessionPaneRowContextController({
    sessionId,
    rootSessionId,
    workspacePath,
    workspaceHomePath,
    workspaceIdentity,
    remoteSessionId,
    readOnly,
    allowWorkspaceFileRewind,
    selectionSideChat,
    snapshot,
    snapshotRef,
    sessionAi,
    modelSelectionView,
    theme,
    codePreviewSettings,
    messageStreamShowReasoning,
    reasoningDisplay,
    reasoningSummaryNote,
    messageStreamShowTodos,
    toolGroupingExploreEnabled,
    toolGroupingTerminalEnabled,
    toolGroupingChangesEnabled,
    intl,
    platform,
    layer,
    attachmentRead,
    attachmentReadRange,
    orvletSessionService,
    configCommandBarrier,
    prewarmBindingRefForHandlers,
    sendTextRef,
    handleDraftSetFastMode,
    handleDraftSetTaskServiceTier,
    handleDraftSelectModel,
    dispatchCommand,
    setCostDialogOpen,
    handleNavigateToRow,
    onOpenBrowserUrl,
    onOpenAutomationsMain,
    onOpenCodeViewer,
    handleAutoOpenAssistantPptx,
    assistantPreviewPptxAutoOpenTarget,
    onOpenFileLink,
    hasOnOpenSubagentSession: Boolean(onOpenSubagentSession),
    handleOpenSubagentSession,
    hasOnOpenPlanDetail: Boolean(onOpenPlanDetail),
    handleOpenPlanDetail,
    hasOnOpenWorkflowRun: Boolean(onOpenWorkflowRun),
    handleOpenWorkflowRun,
    hasOnOpenWorkflowActorSession: Boolean(onOpenWorkflowActorSession),
    handleOpenWorkflowActorSession,
    hasOnOpenWorkflowWorkspace: Boolean(onOpenWorkflowWorkspace),
    handleOpenWorkflowWorkspace,
    hasOnOpenWorkflowArtifact: Boolean(onOpenWorkflowArtifact),
    handleOpenWorkflowArtifact,
    canOpenBackgroundTasks,
    handleOpenBackgroundTasks,
    workflowRunByToolCallId,
    workflowRunByRunId,
    workflowRunPendingQuestionsByRunId,
    workflowGraphByToolCallId,
    workflowDraftByToolCallId,
    handleFetchFileChanges,
    handlePreviewFileRewind,
    handleApplyFileRewind,
  });

  // ── The draft v4 draft session The heat ( m5)──
  // pane Unbound session backstage built phase=draft Session As Preheat Carrier: Configure Writing CAS Direct and first reuse.
  // The expression is unchanged ( shell activeTaskId still null), Preheat, session, just pane within effective Subscribe to the goal.
  const { binding: prewarmBinding } = useDraftSessionPrewarm({
    // A temporary draft is created only when its first message is sent, never prewarmed.
    enabled:
      sessionId === null &&
      draftAgentStartupAllowed &&
      !temporaryDraft &&
      !draftExternalAgentChosen,
    workspaceKey,
    paneId,
    // A new profile choice rebuilds the prewarmed draft session with that profile.
    invalidationVersion: prewarmInvalidationVersion,
    // SessionDataLayer from workspace connection registry: same transport generation of pane/remount
    // Shared identity; provider wrapper The new rebuilding sendCommand The function cannot be misunderstood transport change of generation.
    transportIdentity: layer,
    dispatchCommand,
    // Preheating session only consume the current Root Composer Draft One-time initialization results.
    resolveInitialConfig: resolveInitialDraftConfig,
  });
  const prewarmBindingRef = useRef(prewarmBinding);
  prewarmBindingRef.current = prewarmBinding;
  prewarmBindingRefForHandlers.current = prewarmBindingRef.current;

  const { prewarmSessionId } = resolvePrewarmSessionId({ prewarmBinding });  // A runtime change (liveness recovery triggers workspace-dispose) has not yet dropped the draft
  // Preheat message for persistence. It is forbidden to send it during reconstruction, otherwise attachments will be hung on the disappearing session ( sessionNotFound).
  const { rebuilding: draftRuntimeRebuilding } = useDraftRuntimeRebuildGate({
    enabled: sessionId === null,
    onRuntimeRestart,
    onRuntimeLifecycle,
    prewarmSessionId,
    workspaceIdentity,
    workspacePath,
  });
  const ensureDraftPrewarmConfigBeforeSendRef = useRef<(targetSessionId: string) => Promise<void>>(
    async () => undefined,
  );
  const { effectiveSessionId } = resolveEffectiveSessionId({ sessionId, prewarmSessionId });
  const {
    showModelChangeNotice,
    handleRetrySubscribe,
    handleLoadOlder,
    handleLoadAllOlder,
    connecting,
    queueEditActiveForCurrentComposer,
    errored,
    handleManualReconnect,
    autoReconnect,
    recoverableCommand,
    handleDismissPendingRecovery,
    handleResendPendingCommand,
  } = useSessionPaneSubscriptionAndReconnect({
    sessionId,
    effectiveSessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    provider,
    focused,
    selectionSideChat,
    layer,
    lease,
    setLease,
    state,
    snapshot,
    terminalHandoffHeld,
    terminalHandoffHeldRef,
    prewarmBinding,
    queueEditOperation,
    modelSelectionView,
    intl,
    orvletAgentService,
    onSelectionSideChatUnavailable,
    dispatchCommand,
    handleDraftSessionCreated,
  });
  answerFollowUpBlockedRef.current =
    connecting ||
    draftRuntimeRebuilding ||
    queueEditOperation !== null ||
    composerRestoreRequest !== null;

  const {
    dispatchSlashCommand,
    focusTimelineToLatest,
    handleSendText,
  } = useSessionPaneSendController({
    sessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    intl,
    appFollowupMode,
    modelSelectionView,
    sharedSettings,
    gitService,
    artifactService,
    orvletAgentService,
    handoffGitService,
    handoffFileService,
    designOpener,
    agentCatalog,
    externalTaskOptionsExecutionTransport: externalTaskOptions.options?.execution?.transport,
    cliSlashCommandNames,
    sideAppSlashCommands,
    availableSelectionSideSlashCommandNames,
    costSlashCommandAvailable,
    resumeSlashCommandAvailable,
    sessionInfoSlashCommandAvailable,
    snapshotRef,
    draftConfigRef,
    temporaryDraftRef,
    prewarmBindingRef,
    ensureDraftPrewarmConfigBeforeSendRef,
    voiceToggleRef,
    backgroundSendRef,
    sendTextRef,
    timelineScrollToBottomRef,
    configCommandBarrier,
    coreSlashCommands,
    continuationCommands,
    taskLoopCommands,
    learnCommand,
    phoneControlCommand,
    reviewSlashCommands,
    agentSwitchCommands,
    pluginPanelCommands,
    collabCommands,
    handleCouncilSlashCommand,
    setContextDialogOpen,
    setDoctorDialogOpen,
    setCostDialogOpen,
    setResumeDialogOpen,
    setSessionInfoDialogOpen,
    setSendSubmissionError,
    openLastModelRequest,
    openProviderRateLimits,
    handleDraftSwitchMode,
    ensureDraftModelReadyForSend,
    markDraftProviderNotReady,
    expandPinnedContext,
    createSubmissionFromComposer,
    handleOpenSelectionSideConversationWithPrompt,
    dispatchCommand,
    handleDraftSessionCreated,
    switchTaskAgent,
  });

  // Whether the composer has text, for the next-prompt suggestion (specs/prompt-suggestions.md).
  const [composerHasContent, setComposerHasContent] = useState(false);
  const { handleComposerDraftStateChange } = useSessionPaneHandleComposerDraftStateChange({
    composerDraftStateRef,
    setComposerHasContent,
  });
  const nextPromptSuggestion = useNextPromptSuggestion({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    sessionId: readOnly ? null : (sessionId ?? null),
    snapshot: snapshot?.sessionId === sessionId ? snapshot : null,
    composerEmpty: !composerHasContent,
    providerIsLocal: isLocalModelProvider(
      providerSettingsRead.state.status === "ready" ? providerSettingsRead.state.view.providers : null,
      snapshot?.config.modelSelection?.providerId ?? snapshot?.config.provider ?? undefined,
    ),
  });
  const { clearQueueEditOperation } = useSessionPaneClearQueueEditOperation({
    queueEditOperationRef,
    setQueueEditOperation,
  });
  const { answerFollowUpApplied } = resolveAnswerFollowUpApplied({ answerFollowUp });
  const { handleComposerRestoreApplied } = useSessionPaneHandleComposerRestoreApplied({
    setComposerRestoreRequest,
    clearQueueEditOperation,
    answerFollowUpApplied,
  });

  const {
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
  } = useSessionPaneQueueAndTurnActions({
    paneId,
    sessionId,
    sessionLeaseReady,
    lease,
    prewarmSessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    provider,
    readOnly,
    selectionSideChat,
    snapshot,
    snapshotRef,
    snapshotSessionId,
    snapshotFollowupMode,
    snapshotRevision,
    appFollowupMode,
    draftConfig,
    draftConfigRef,
    modelSelectionView,
    reloadModelSelection: modelSelectionRead.reload,
    prewarmBindingRef,
    ensureDraftPrewarmConfigBeforeSendRef,
    sendCompressionCommandRef,
    queueEditOperationRef,
    setQueueEditOperation,
    clearQueueEditOperation,
    composerDraftStateRef,
    composerBindingRef,
    setComposerRestoreRequest,
    nextComposerRestoreRequestIdRef,
    configCommandBarrier,
    sharedSettings,
    intl,
    orvletSessionService,
    orvletTaskService,
    gitWorktreeReviewSourceId,
    onOpenGitReview,
    onOpenSubagentDirectory,
    handleOpenSubagentDirectory,
    onSessionCreated,
    handleDraftSelectModel,
    handleDraftSelectThought,
    showModelChangeNotice,
    dispatchCommand,
    dispatchSlashCommand,
    focusTimelineToLatest,
  });

  const {
    stopRequested,
    handleStop,
    handleStopFromButton,
    handlePauseGoal,
    handleResumeGoal,
    interruptionCommandPending,
    handleContinueStoppedRun,
    continuePending,
    latestFailureNoticeShows,
    turnFailureContinueAction,
    handleResumeInterruptedTurn,
    handleDiscardInterruptedTurn,
    handleRestoreInterruptedFiles,
    requestCompact,
    keepForPrompt,
    requestRestart,
    handleSetTaskRouting,
    handleSetAdvisorModel,
    handleSetSubagentDelegation,
  } = useSessionPaneExecutionControls({
    sessionId,
    workspacePath,
    workspaceIdentity,
    workspaceKey,
    readOnly,
    focused,
    composerHasContent,
    snapshot,
    snapshotRef,
    composerDraftStateRef,
    setComposerRestoreRequest,
    nextComposerRestoreRequestIdRef,
    intl,
    dispatchCommand,
  });

  const {
    voiceAvatar,
    voiceTaskCommands,
    voiceConversation,
    voiceAvatarCharacter,
  } = useSessionPaneVoiceAndMeetingNotes({
    sessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    readOnly,
    focused,
    snapshot,
    snapshotRef,
    platform,
    attachmentPut,
    createSubmissionFromComposer,
    handleSendText,
    handleStop,
    dispatchCommand,
    voiceToggleRef,
  });

  const {
    retryActionsEnabled,
    forkActionsEnabled,
    editActionsEnabled,
    isDraft,
    timelineSnapshot,
    timelineWindowRows,
    transcriptRows,
    taskLoopService,
    taskLoop,
    taskLoopChipVisible,
    handleSwitchMode,
    summarizeUpToValue,
    sessionAnnotationsValue,
  } = useSessionPaneTranscriptAndLoop({
    sessionId,
    sessionLeaseReady,
    lease,
    snapshot,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    readOnly,
    selectionSideChat,
    annotationTaskId,
    transcriptView,
    setTranscriptView,
    workspaceBadge,
    onClosePane,
    draftConfigRef,
    handleDraftSwitchMode,
    applyComposerModeRef,
    dispatchConfigCas,
    dispatchCommand,
    intl,
  });
  const initialDraftConfigForDiagnostics = isDraft ? resolveInitialDraftConfig() : undefined;

  const {
    subagents,
    runningBackgroundWorkCount,
    runningAgentCount,
    terminalSectionOpen,
    setTerminalSectionOpen,
    agentSectionOpen,
    setAgentSectionOpen,
    workflowSectionOpen,
    setWorkflowSectionOpen,
    effectiveSummaryPanelVariantOverride,
    handleSummaryPanelVariantChange,
    soleRunningWorkflowRunTarget,
    handleOpenRunningBackgroundWorks,
    statusPanelLayout,
    controlLastError,
    composerError,
    handleDismissComposerError,
    handleOpenModelSettings,
    bridgeOpen,
    setBridgeOpen,
    composerToolbarExtraAction,
    composerNextPromptGhost,
    pendingGuideProjection,
    hasSplitOrPaneHeader,
  } = useSessionPaneStatusAndErrors({
    sessionId,
    rootSessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    workspaceKey,
    isDraft,
    selectionSideChat,
    blockingInteractionId,
    snapshot,
    snapshotRef,
    sessionPlans: state.sessionPlans,
    gitSummary,
    gitDirtyFileCount,
    gitWorktreeChangeSummary,
    summaryPanelVariantOverride,
    onSummaryPanelVariantOverrideChange,
    canOpenBackgroundTasks,
    backgroundTasksRootSessionId,
    handleOpenBackgroundTasks,
    onOpenWorkflowRun,
    handleOpenWorkflowRunFromPanel,
    onSyncSubagentSessionTabs,
    draftModelReadinessError,
    dismissDraftModelReadinessError,
    sendSubmissionError,
    setSendSubmissionError,
    openSettingsTab,
    nextPromptSuggestion,
    onPaneDragStart,
    onPanePointerDown,
    onSplitRight,
    onSplitDown,
    onSplitDownFullWidth,
    bottomSpan,
    onToggleBottomSpan,
    workspaceBadge,
    onClosePane,
    taskLoopChipVisible,
    taskLoop,
    taskLoopService,
  });

  const composerNode = (
    <SessionPaneComposerNode
      readOnly={readOnly}
      isDraft={isDraft}
      focused={focused}
      activeQueueEdit={activeQueueEdit}
      connecting={connecting}
      draftRuntimeRebuilding={draftRuntimeRebuilding}
      queueEditActiveForCurrentComposer={queueEditActiveForCurrentComposer}
      canOpenBackgroundTasks={canOpenBackgroundTasks}
      soleRunningWorkflowRunTarget={soleRunningWorkflowRunTarget}
      runningBackgroundWorkCount={runningBackgroundWorkCount}
      runningAgentCount={runningAgentCount}
      sessionId={sessionId}
      effectiveSessionId={effectiveSessionId}
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
      remoteSessionId={remoteSessionId}
      provider={provider}
      snapshot={snapshot}
      draftConfig={draftConfig}
      composerDraft={composerDraft}
      composerToolbarExtraAction={composerToolbarExtraAction}
      composerNextPromptGhost={composerNextPromptGhost}
      draftComposerHeader={draftComposerHeader}
      draftComposerFooter={draftComposerFooter}
      presetInsertRequest={presetInsertRequest}
      composerTextInsertRequest={composerTextInsertRequest}
      modelSelectionView={modelSelectionView}
      modelSelectionState={modelSelectionRead.state}
      modelSelectionReload={modelSelectionRead.reload}
      attachmentPut={attachmentPut}
      onRuntimeRestart={onRuntimeRestart}
      onRuntimeLifecycle={onRuntimeLifecycle}
      composerSubmissionReady={composerSubmissionReady}
      updateComposerContent={updateComposerContent}
      replaceComposerDraft={replaceComposerDraft}
      createSubmissionFromComposer={createSubmissionFromComposer}
      externalPlanSupported={externalPlanSupported}
      blockingInteractionId={blockingInteractionId}
      composerRestoreRequest={composerRestoreRequest}
      composerError={composerError}
      onSetTaskMcpServerEnabled={handleSetTaskMcpServerEnabled}
      onPinDiagnostics={handlePinDiagnostics}
      onPinTestLog={handlePinTestLog}
      onSetContextLimit={handleSetContextLimit}
      onSetTaskFastMode={handleSetTaskFastMode}
      onSetTaskServiceTier={handleSetTaskServiceTier}
      onComposerInsertApplied={handleComposerInsertApplied}
      isLocalComposerCommand={isLocalComposerCommand}
      onLocalComposerCommand={handleLocalComposerCommand}
      onSendText={handleSendText}
      onComposerDraftStateChange={handleComposerDraftStateChange}
      onComposerRestoreApplied={handleComposerRestoreApplied}
      onStopFromButton={handleStopFromButton}
      stopRequested={stopRequested}
      onSelectModel={handleSelectModel}
      onSelectThought={handleSelectThought}
      onSetAdvisorModel={handleSetAdvisorModel}
      onSetSubagentDelegation={handleSetSubagentDelegation}
      onSetTaskRouting={handleSetTaskRouting}
      onSwitchMode={handleSwitchMode}
      onOpenRunningBackgroundWorks={handleOpenRunningBackgroundWorks}
      onRecoverCustomModelSelection={handleRecoverCustomModelSelection}
      onSendCompressionCommand={handleSendCompressionCommand}
      onDismissComposerError={handleDismissComposerError}
      onOpenModelSettings={handleOpenModelSettings}
      onOpenCodeViewer={onOpenCodeViewer}
      selectionSideChat={selectionSideChat}
      appSlashCommands={appSlashCommands}
      onDropTargetControllerChange={handleDropTargetControllerChange}
    />
  );
  const aiSuggestionNode = (
    <SessionPaneAiSuggestionNode
      suggestion={aiSuggestionHidden ? undefined : aiSuggestionUsage.usage?.ai?.suggestion}
      sessionId={sessionId}
      dispatchConfigCas={dispatchConfigCas}
      switchTaskAgent={switchTaskAgent}
      dispatchCommand={dispatchCommand}
      setAiSuggestionHidden={setAiSuggestionHidden}
    />
  );
  const conversationBottomDockContent = (
    <SessionPaneBottomDockContent
      readOnly={readOnly}
      sessionId={sessionId}
      snapshot={snapshot}
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
      remoteSessionId={remoteSessionId}
      workspaceKey={workspaceKey}
      nextPromptSuggestion={nextPromptSuggestion}
      setComposerRestoreRequest={setComposerRestoreRequest}
      nextComposerRestoreRequestIdRef={nextComposerRestoreRequestIdRef}
      recoverableCommand={recoverableCommand}
      handleResendPendingCommand={handleResendPendingCommand}
      handleDismissPendingRecovery={handleDismissPendingRecovery}
      interruptionCommandPending={interruptionCommandPending}
      handleResumeInterruptedTurn={handleResumeInterruptedTurn}
      handleDiscardInterruptedTurn={handleDiscardInterruptedTurn}
      handleRestoreInterruptedFiles={handleRestoreInterruptedFiles}
      composerHasContent={composerHasContent}
      continuePending={continuePending}
      handleContinueStoppedRun={handleContinueStoppedRun}
      latestFailureNoticeShows={latestFailureNoticeShows}
      pendingGuideProjection={pendingGuideProjection}
      handleDeleteQueueItem={handleDeleteQueueItem}
      handleEditQueueItem={handleEditQueueItem}
      activeQueueEdit={activeQueueEdit}
      queueEditor={queueEditor}
      queueEditActiveForCurrentComposer={queueEditActiveForCurrentComposer}
      queueEditOperation={queueEditOperation}
      handleSendQueuedNow={handleSendQueuedNow}
      sharedSettings={sharedSettings}
      queueCurrentModel={queueCurrentModel}
      handleReorderQueueItem={handleReorderQueueItem}
      handleResumeQueue={handleResumeQueue}
      provider={provider}
      collabInput={collabInput}
      voiceTaskCommandsHost={voiceTaskCommands.host}
      voiceConversation={voiceConversation}
      voiceAvatar={voiceAvatar}
      voiceAvatarCharacter={voiceAvatarCharacter}
      sessionRecapCard={sessionRecap.card}
      contextPins={contextPins}
      latestTestRun={latestTestRun}
      connecting={connecting}
      draftRuntimeRebuilding={draftRuntimeRebuilding}
      addContextPin={addContextPin}
      removeContextPin={removeContextPin}
      aiSuggestionNode={aiSuggestionNode}
      snapshotRef={snapshotRef}
      dispatchCommand={dispatchCommand}
      composerNode={composerNode}
      taskLoopDialog={taskLoopCommands.dialog}
    />
  );
  const bridgeDialog = bridgeOpen && sessionId && snapshot ? (
    <ConversationBridgeDialog
      sessionId={sessionId}
      workspaceKey={workspaceKey}
      workspacePath={workspacePath}
      {...(workspaceIdentity ? { workspaceIdentity } : {})}
      title={snapshot.meta?.title ?? ""}
      getEntries={() => collectConversationExportEntries(snapshot.rows.window)}
      onOpenCouncil={isDesktop ? requestNewCouncil : undefined}
      onClose={() => setBridgeOpen(false)}
    />
  ) : null;
  const { conversationBottomDock, branchPullRequestMenu } = SessionPaneBottomDock({
    selectionSideChat,
    rootSessionId,
    sessionId,
    snapshot,
    readOnly,
    bridgeDialog,
    workspacePath,
    workspaceIdentity,
    conversationBottomDockContent,
    isDraft,
    temporarySession,
    remoteSessionId,
    gitSummary,
  });

  const handleWorktreeReady = () => {
    const current = snapshotRef.current;
    if (
      !readOnly &&
      sessionId &&
      current?.queue.autoDrain &&
      current.queue.items.length > 0
    ) {
      void dispatchCommand(
        "setAutoDrain",
        { autoDrain: true },
        sessionId,
        current.revision,
      ).catch(() => {
        logger.warn("Worktree setup completed, but queued input could not be resumed");
      });
    }
  };

  return (
    <div
      data-testid={testId(TID_V4_SESSION_PANE, paneId)}
      data-session-id={sessionId ?? "draft"}
      data-focus-area="conversation"
      data-initial-draft-provider={initialDraftConfigForDiagnostics?.provider ?? ""}
      data-initial-draft-model={initialDraftConfigForDiagnostics?.model ?? ""}
      data-projection-seq={snapshot?.seq ?? ""}
      data-running-subagent-ids={subagents.running.map((item) => item.childSessionId).join(",")}
      data-running-subagent-work-ids={(snapshot?.backgroundWorks ?? [])
        .filter((work) => work.kind === "subagent" && work.status === "running")
        .map((work) => work.childSessionId ?? work.workId)
        .join(",")}
      data-v4-conversation-drop-target="true"
      onDragOver={effectiveDropTargetController?.onDragOver}
      onDragLeave={effectiveDropTargetController?.onDragLeave}
      onDrop={effectiveDropTargetController?.onDrop}
      className="relative flex h-full min-h-0 flex-col"
    >
      <SessionPaneTopChrome
        controller={effectiveDropTargetController}
        onWorktreeReady={handleWorktreeReady}
        conversationExportDialog={conversationExportDialog}
        taskOutputsDialog={taskOutputsDialog}
        readOnlyShareDialog={readOnlyShareDialog}
        publishConversationDialog={publishConversationDialog}
        copyPickerDialog={copyPickerDialog}
        checkpointTreeDialog={checkpointTreeDialog}
        editFromHereDialog={editFromHereDialog}
        branchDiffTarget={branchDiffTarget}
        setBranchDiffTarget={setBranchDiffTarget}
        temporaryDraft={temporaryDraft}
        temporarySession={temporarySession}
        intl={intl}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        workspaceKey={workspaceKey}
        sessionId={sessionId}
        remoteSessionId={remoteSessionId}
        contextDialogOpen={contextDialogOpen}
        setContextDialogOpen={setContextDialogOpen}
        usageContextWindow={snapshot?.usage?.contextWindow}
        phoneControlDialog={phoneControlCommand.dialog}
        doctorDialogOpen={doctorDialogOpen}
        setDoctorDialogOpen={setDoctorDialogOpen}
        presetCommandsDialog={presetCommands.dialog}
        promptTemplateCommandsDialog={promptTemplateCommands.dialog}
        costDialogOpen={costDialogOpen}
        setCostDialogOpen={setCostDialogOpen}
        cumulativeUsage={snapshot?.usage?.cumulative}
        dispatchCommand={dispatchCommand}
        setAiSuggestionHidden={setAiSuggestionHidden}
        resumeDialogOpen={resumeDialogOpen}
        setResumeDialogOpen={setResumeDialogOpen}
        onSessionCreated={onSessionCreated}
        sessionInfoDialogOpen={sessionInfoDialogOpen}
        setSessionInfoDialogOpen={setSessionInfoDialogOpen}
        readOnly={readOnly}
        sessionAi={sessionAi}
        snapshot={snapshot}
        taskOptionsServerTask={taskOptionsServerTask}
        externalTaskOptions={externalTaskOptions}
        requestRestart={requestRestart}
        draftExternalAgentChoice={draftExternalAgentChoice}
        agentCatalog={agentCatalog}
        dedicatedTaskOptionsAgent={dedicatedTaskOptionsAgent}
        handleDraftSessionCreated={handleDraftSessionCreated}
        openSettingsTab={openSettingsTab}
      />
      <SessionPaneConversationLayout
        conversationLayoutContainerRef={conversationLayoutContainerRef}
        snapshot={snapshot}
        statusPanelLayout={statusPanelLayout}
        onSplitRight={onSplitRight}
        onSplitDown={onSplitDown}
        onSplitDownFullWidth={onSplitDownFullWidth}
        bottomSpan={bottomSpan}
        onToggleBottomSpan={onToggleBottomSpan}
        onClosePane={onClosePane}
        onPaneDragStart={onPaneDragStart}
        onPaneDragEnd={onPaneDragEnd}
        onPanePointerDown={onPanePointerDown}
        workspaceBadge={workspaceBadge}
        sessionAi={sessionAi}
        sessionId={sessionId}
        modelSelectionView={modelSelectionView}
        requestCompact={requestCompact}
        keepForPrompt={keepForPrompt}
        taskLoopChipVisible={taskLoopChipVisible}
        taskLoop={taskLoop}
        taskLoopService={taskLoopService}
        hasSplitOrPaneHeader={hasSplitOrPaneHeader}
        branchPullRequestMenu={branchPullRequestMenu}
        isDraft={isDraft}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        gitSummary={gitSummary}
        gitDirtyFileCount={gitDirtyFileCount}
        gitWorktreeReviewSourceId={gitWorktreeReviewSourceId}
        gitWorktreeChangeSummary={gitWorktreeChangeSummary}
        activeTaskChangeSummary={activeTaskChangeSummary}
        selectionSideChat={selectionSideChat}
        sessionPlans={state.sessionPlans}
        subagents={subagents}
        rootSessionId={rootSessionId}
        effectiveSummaryPanelVariantOverride={effectiveSummaryPanelVariantOverride}
        handleSummaryPanelVariantChange={handleSummaryPanelVariantChange}
        terminalSectionOpen={terminalSectionOpen}
        setTerminalSectionOpen={setTerminalSectionOpen}
        agentSectionOpen={agentSectionOpen}
        setAgentSectionOpen={setAgentSectionOpen}
        workflowSectionOpen={workflowSectionOpen}
        setWorkflowSectionOpen={setWorkflowSectionOpen}
        onRefreshGit={onRefreshGit}
        onOpenGitReview={onOpenGitReview}
        readOnly={readOnly}
        handlePauseGoal={handlePauseGoal}
        handleResumeGoal={handleResumeGoal}
        onOpenPlanDetail={onOpenPlanDetail}
        handleOpenPlanDetail={handleOpenPlanDetail}
        onOpenBackgroundBash={onOpenBackgroundBash}
        remoteSessionId={remoteSessionId}
        handleCancelBackgroundWork={handleCancelBackgroundWork}
        onOpenSubagentSession={onOpenSubagentSession}
        handleOpenSubagentSession={handleOpenSubagentSession}
        onOpenSubagentDirectory={onOpenSubagentDirectory}
        handleOpenSubagentDirectory={handleOpenSubagentDirectory}
        onOpenWorkflowRun={onOpenWorkflowRun}
        handleOpenWorkflowRunFromPanel={handleOpenWorkflowRunFromPanel}
        endedWorkflowRunCount={endedWorkflowRunCount}
        onOpenWorkflowRunDirectory={onOpenWorkflowRunDirectory}
        handleOpenWorkflowRunDirectoryFromPanel={handleOpenWorkflowRunDirectoryFromPanel}
        sessionLeaseReady={sessionLeaseReady}
        timelineSnapshot={timelineSnapshot}
        temporarySession={temporarySession}
        orvletTaskService={orvletTaskService}
        controlLastError={controlLastError}
        terminalHandoff={terminalHandoff}
        terminalHandoffService={terminalHandoffService}
        errored={errored}
        autoReconnect={autoReconnect}
        stateLastError={state.lastError}
        intl={intl}
        handleManualReconnect={handleManualReconnect}
        handleRetrySubscribe={handleRetrySubscribe}
        connecting={connecting}
        pluginReferenceIconsEnabled={pluginReferenceIconsEnabled}
        summarizeUpToValue={summarizeUpToValue}
        sessionAnnotationsValue={sessionAnnotationsValue}
        transcriptView={transcriptView}
        answerFollowUpTarget={answerFollowUp.target}
        turnFailureContinueAction={turnFailureContinueAction}
        timelineScrollToBottomRef={timelineScrollToBottomRef}
        timelineScrollToQueryRef={timelineScrollToQueryRef}
        transcriptRows={transcriptRows}
        timelineWindowRows={timelineWindowRows}
        pendingGuideProjection={pendingGuideProjection}
        timelineScrollMemoryKey={timelineScrollMemoryKey}
        rowContext={rowContext}
        stateLoadingOlder={state.loadingOlder}
        turnNavigatorDirectoryRevision={state.turnNavigatorDirectoryRevision}
        hasDotService={Boolean(dotService)}
        saveDotFeedback={saveDotFeedback}
        bottomDock={conversationBottomDock}
        compactDraftLayout={compactDraftLayout}
        focused={focused}
        conversationFindQuery={conversationFindQuery}
        conversationFindActiveIndex={conversationFindActiveIndex}
        conversationFindNavigationRequestId={conversationFindNavigationRequestId}
        onConversationFindMatchStateChange={onConversationFindMatchStateChange}
        searchResultHighlightRequest={searchResultHighlightRequest}
        onSearchResultHighlightDone={onSearchResultHighlightDone}
        blockingInteractionId={blockingInteractionId}
        selectionSideActionBlocked={selectionSideActionBlocked}
        forkActionsEnabled={forkActionsEnabled}
        handleFork={handleFork}
        retryActionsEnabled={retryActionsEnabled}
        handleRegenerate={handleRegenerate}
        editActionsEnabled={editActionsEnabled}
        handleEdit={handleEdit}
        handleLoadOlder={handleLoadOlder}
        handleLoadAllOlder={handleLoadAllOlder}
        handleAddSelectionToCurrentTask={handleAddSelectionToCurrentTask}
        handleQuoteSelectionInReply={handleQuoteSelectionInReply}
        handleTranslateSelection={handleTranslateSelection}
        handleCiteSelection={handleCiteSelection}
        handleOpenSelectionSideConversation={handleOpenSelectionSideConversation}
        orvletAgentService={orvletAgentService}
      />
    </div>
  );
}
