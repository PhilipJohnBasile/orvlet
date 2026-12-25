// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Status panel coordination, background-work section toggles & notifications,
// subagent tab sync, composer error projection, and composer toolbar extras
// for SessionPane (row 3494).

import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type DragEvent,
  type PointerEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import type { GitRepositorySummary } from "@orvlet/shared";
import type {
  ConversationSnapshot,
  QueueItem,
  QueueState,
} from "@orvlet/shared/orvlet-protocol-v4";
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import { notifyBackgroundWorkStarted } from "@/lib/backgroundTasksBridge.js";
import type { OrvletUiError } from "@/lib/orvletUiError.js";
import { setSelectionSideChatBlocked } from "@/lib/selectionSideChatRuntime.js";
import { recordTaskOpenTodos } from "@/lib/taskOpenTodos.js";
import type {
  OpenScopedWorkflowRunSideTabRequest,
  SyncSubagentSessionTabsRequest,
} from "@/lib/workspaceSidePane.js";
import type { PaneWorkspaceBadge } from "@/v4/ConversationHeader.js";
import type { ChatViewSummaryPanelVariant } from "@/v4/legacyChatViewTypes.js";
import type { useConversationProjection } from "@/v4/useConversationProjection.js";
import { resolveComposerError } from "../composerError.js";
import { resolveComposerErrorProjection } from "../composerErrorProjection.js";
import { resolveHasSnapshot } from "../hasSnapshot.js";
import { resolveHasSplitOrPaneHeader } from "../hasSplitOrPaneHeader.js";
import { resolvePendingGuideValue } from "../pendingGuideValue.js";
import { resolveRunningWorkCounts } from "../runningWorkCounts.js";
import { resolveShouldUseStatusPanelInlineLayout } from "../shouldUseStatusPanelInlineLayout.js";
import { resolveStatusPanelLayout } from "../statusPanelLayout.js";
import { resolveStatusPanelVariant } from "../statusPanelVariant.js";
import { resolveSubagentsProjection } from "../subagentsProjection.js";
import { resolveSummaryPanelVariantOverride } from "../summaryPanelVariantOverride.js";
import { useSessionPaneBringBackToThread } from "../useSessionPaneBringBackToThread.js";
import { useSessionPaneComposerNextPromptGhost } from "../useSessionPaneComposerNextPromptGhost.js";
import { useSessionPaneComposerToolbarExtraAction } from "../useSessionPaneComposerToolbarExtraAction.js";
import { useSessionPaneHandleDismissComposerError } from "../useSessionPaneHandleDismissComposerError.js";
import {
  useSessionPaneHandleOpenModelSettings,
  type SessionPaneHandleOpenModelSettingsInput,
} from "../useSessionPaneHandleOpenModelSettings.js";
import {
  useSessionPaneHandleOpenRunningBackgroundWorks,
  type SessionPaneHandleOpenRunningBackgroundWorksInput,
} from "../useSessionPaneHandleOpenRunningBackgroundWorks.js";
import { useSessionPaneSoleRunningWorkflowRunTarget } from "../useSessionPaneSoleRunningWorkflowRunTarget.js";
import { useSessionPaneStatusPanelModel } from "../useSessionPaneStatusPanelModel.js";
import { useSessionPaneSummaryPanelVariant } from "../useSessionPaneSummaryPanelVariant.js";

type SessionPlans = ReturnType<typeof useConversationProjection>["sessionPlans"];

export interface SessionPaneStatusAndErrorsInput {
  sessionId: string | null;
  rootSessionId: string | undefined;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  remoteSessionId: string | null | undefined;
  workspaceKey: string;
  isDraft: boolean;
  selectionSideChat: boolean;
  blockingInteractionId: string | null;
  snapshot: ConversationSnapshot | null;
  snapshotRef: RefObject<ConversationSnapshot | null>;
  sessionPlans: SessionPlans;
  gitSummary: GitRepositorySummary | null | undefined;
  gitDirtyFileCount: number | undefined;
  gitWorktreeChangeSummary: { added: number; removed: number } | null | undefined;
  summaryPanelVariantOverride: ChatViewSummaryPanelVariant | null | undefined;
  onSummaryPanelVariantOverrideChange:
    | ((variant: ChatViewSummaryPanelVariant | null) => void)
    | undefined;
  canOpenBackgroundTasks: boolean;
  backgroundTasksRootSessionId: string | null;
  handleOpenBackgroundTasks: () => void;
  onOpenWorkflowRun: ((request: OpenScopedWorkflowRunSideTabRequest) => void) | undefined;
  handleOpenWorkflowRunFromPanel: SessionPaneHandleOpenRunningBackgroundWorksInput["handleOpenWorkflowRunFromPanel"];
  onSyncSubagentSessionTabs: ((request: SyncSubagentSessionTabsRequest) => void) | undefined;
  draftModelReadinessError: OrvletUiError | null;
  dismissDraftModelReadinessError: () => void;
  sendSubmissionError: OrvletUiError | null;
  setSendSubmissionError: Dispatch<SetStateAction<OrvletUiError | null>>;
  openSettingsTab: SessionPaneHandleOpenModelSettingsInput["openSettingsTab"];
  nextPromptSuggestion: { text: string; dismiss: () => void } | null;
  onPaneDragStart: ((event: DragEvent<HTMLElement>) => void) | undefined;
  onPanePointerDown: ((event: PointerEvent<HTMLElement>) => void) | undefined;
  onSplitRight: (() => void) | undefined;
  onSplitDown: (() => void) | undefined;
  onSplitDownFullWidth: (() => void) | undefined;
  bottomSpan: "full" | "local" | undefined;
  onToggleBottomSpan: (() => void) | undefined;
  workspaceBadge: PaneWorkspaceBadge | undefined;
  onClosePane: (() => void) | undefined;
  taskLoopChipVisible: boolean;
  taskLoop: unknown;
  taskLoopService: unknown;
}

export function useSessionPaneStatusAndErrors(input: SessionPaneStatusAndErrorsInput) {
  const {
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
    canOpenBackgroundTasks,
    backgroundTasksRootSessionId,
  } = input;

  const [dismissedErrorKeys, setDismissedErrorKeys] = useState<readonly string[]>([]);
  const [paneLocalSummaryPanelVariantOverride, setPaneLocalSummaryPanelVariantOverride] =
    useState<ChatViewSummaryPanelVariant | null>(null);
  const [terminalSectionOpen, setTerminalSectionOpen] = useState(false);
  const [agentSectionOpen, setAgentSectionOpen] = useState(false);
  const [workflowSectionOpen, setWorkflowSectionOpen] = useState(false);
  const [bridgeOpen, setBridgeOpen] = useState(false);

  const { effectiveSummaryPanelVariantOverride } = resolveSummaryPanelVariantOverride({
    onSummaryPanelVariantOverrideChange: input.onSummaryPanelVariantOverrideChange,
    summaryPanelVariantOverride: input.summaryPanelVariantOverride,
    paneLocalSummaryPanelVariantOverride,
  });
  const { handleSummaryPanelVariantChange } = useSessionPaneSummaryPanelVariant({
    onSummaryPanelVariantOverrideChange: input.onSummaryPanelVariantOverrideChange,
    setPaneLocalSummaryPanelVariantOverride,
  });

  const { subagents } = resolveSubagentsProjection({ snapshot });
  useEffect(() => {
    if (!sessionId || subagents.revision === 0 || !input.onSyncSubagentSessionTabs) return;
    input.onSyncSubagentSessionTabs({
      rootSessionId: rootSessionId ?? sessionId,
      parentSessionId: sessionId,
      validChildSessionIds: subagents.childSessionIds,
    });
  }, [
    input.onSyncSubagentSessionTabs,
    rootSessionId,
    sessionId,
    subagents.childSessionIds,
    subagents.revision,
  ]);
  useEffect(() => {
    if (!selectionSideChat || !sessionId) return;
    setSelectionSideChatBlocked(sessionId, Boolean(blockingInteractionId));
    return () => setSelectionSideChatBlocked(sessionId, false);
  }, [blockingInteractionId, selectionSideChat, sessionId]);

  const isOfficeMode = useIsOfficeMode();
  useEffect(() => {
    if (!sessionId || !snapshot || selectionSideChat) return;
    recordTaskOpenTodos({
      workspacePath,
      workspaceIdentity,
      taskId: sessionId,
      plan: snapshot.plan?.items,
    });
  }, [selectionSideChat, sessionId, snapshot, workspaceIdentity, workspacePath]);

  const { statusPanelModel } = useSessionPaneStatusPanelModel({
    isOfficeMode,
    workspacePath,
    gitSummary: input.gitSummary,
    gitDirtyFileCount: input.gitDirtyFileCount,
    gitWorktreeChangeSummary: input.gitWorktreeChangeSummary,
    selectionSideChat,
    snapshot,
    sessionPlans: input.sessionPlans,
    runningSubagents: subagents.running,
  });
  const {
    runningBackgroundWorkCount,
    runningTerminalCount,
    runningAgentCount,
    runningWorkflowCount,
  } = resolveRunningWorkCounts({ statusPanelModel });

  const previousRunningBackgroundWorkCountRef = useRef<number | null>(null);
  useEffect(() => {
    previousRunningBackgroundWorkCountRef.current = null;
  }, [sessionId]);
  useEffect(() => {
    const previous = previousRunningBackgroundWorkCountRef.current;
    previousRunningBackgroundWorkCountRef.current = runningBackgroundWorkCount;
    if (previous === null || runningBackgroundWorkCount <= previous) return;
    if (!canOpenBackgroundTasks || !backgroundTasksRootSessionId || selectionSideChat) return;
    notifyBackgroundWorkStarted({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
      rootSessionId: backgroundTasksRootSessionId,
    });
  }, [
    backgroundTasksRootSessionId,
    canOpenBackgroundTasks,
    remoteSessionId,
    runningBackgroundWorkCount,
    selectionSideChat,
    workspaceIdentity,
    workspacePath,
  ]);

  useEffect(() => {
    setTerminalSectionOpen(false);
    setAgentSectionOpen(false);
    setWorkflowSectionOpen(false);
  }, [sessionId]);
  useEffect(() => {
    if (runningTerminalCount === 0) setTerminalSectionOpen(false);
  }, [runningTerminalCount]);
  useEffect(() => {
    if (runningWorkflowCount === 0) setWorkflowSectionOpen(false);
  }, [runningWorkflowCount]);
  useEffect(() => {
    if (runningAgentCount === 0) setAgentSectionOpen(false);
  }, [runningAgentCount]);

  const { soleRunningWorkflowRunTarget } = useSessionPaneSoleRunningWorkflowRunTarget({
    onOpenWorkflowRun: input.onOpenWorkflowRun,
    statusPanelModel,
  });
  const { handleOpenRunningBackgroundWorks } = useSessionPaneHandleOpenRunningBackgroundWorks({
    runningBackgroundWorkCount,
    soleRunningWorkflowRunTarget,
    handleOpenWorkflowRunFromPanel: input.handleOpenWorkflowRunFromPanel,
    canOpenBackgroundTasks,
    handleOpenBackgroundTasks: input.handleOpenBackgroundTasks,
    setTerminalSectionOpen,
    setAgentSectionOpen,
    setWorkflowSectionOpen,
    handleSummaryPanelVariantChange,
    runningTerminalCount,
    runningAgentCount,
    runningWorkflowCount,
  });
  const { statusPanelVariant } = resolveStatusPanelVariant({
    variantOverride: effectiveSummaryPanelVariantOverride,
  });
  const { shouldUseStatusPanelInlineLayout } = resolveShouldUseStatusPanelInlineLayout({
    isDraft,
    statusPanelModel,
    statusPanelVariant,
  });
  const { statusPanelLayout } = resolveStatusPanelLayout({
    shouldUseStatusPanelInlineLayout,
    statusPanelVariant,
  });

  const { controlLastError, controlLastErrorKey, projectedComposerError } =
    resolveComposerErrorProjection({ snapshot, sessionId, dismissedErrorKeys });
  const { composerError } = resolveComposerError({
    draftModelReadinessError: input.draftModelReadinessError,
    sendSubmissionError: input.sendSubmissionError,
    projectedComposerError,
  });
  useEffect(() => {
    input.setSendSubmissionError(null);
  }, [input.setSendSubmissionError, sessionId]);
  const { handleDismissComposerError } = useSessionPaneHandleDismissComposerError({
    draftModelReadinessError: input.draftModelReadinessError,
    dismissDraftModelReadinessError: input.dismissDraftModelReadinessError,
    sendSubmissionError: input.sendSubmissionError,
    setSendSubmissionError: input.setSendSubmissionError,
    controlLastErrorKey,
    setDismissedErrorKeys,
  });
  const { handleOpenModelSettings } = useSessionPaneHandleOpenModelSettings({
    openSettingsTab: input.openSettingsTab,
  });

  const { hasSnapshot } = resolveHasSnapshot({ snapshot });
  const { bringBackToThread } = useSessionPaneBringBackToThread({
    snapshotRef,
    rootSessionId,
    workspaceKey,
  });
  const { composerToolbarExtraAction } = useSessionPaneComposerToolbarExtraAction({
    selectionSideChat,
    rootSessionId,
    sessionId,
    hasSnapshot,
    bringBackToThread,
    setBridgeOpen,
  });
  const { composerNextPromptGhost } = useSessionPaneComposerNextPromptGhost({
    nextPromptSuggestion: input.nextPromptSuggestion,
    sessionId,
  });
  const pendingGuideProjection: {
    pendingGuides: readonly QueueItem[];
    visibleQueue: QueueState;
  } | null = resolvePendingGuideValue({ snapshot }).pendingGuideProjection;
  const { hasSplitOrPaneHeader } = resolveHasSplitOrPaneHeader({
    onPaneDragStart: input.onPaneDragStart,
    onPanePointerDown: input.onPanePointerDown,
    onSplitRight: input.onSplitRight,
    onSplitDown: input.onSplitDown,
    onSplitDownFullWidth: input.onSplitDownFullWidth,
    bottomSpan: input.bottomSpan,
    onToggleBottomSpan: input.onToggleBottomSpan,
    workspaceBadge: input.workspaceBadge,
    onClosePane: input.onClosePane,
    snapshot,
    taskLoopChipVisible: input.taskLoopChipVisible,
    taskLoop: input.taskLoop,
    taskLoopService: input.taskLoopService,
  });

  return {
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
  };
}
