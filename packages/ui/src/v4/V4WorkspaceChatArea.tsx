/* oxlint-disable eslint(max-lines) -- V4WorkspaceChatArea is a screenshot workbench host that centrally manages pane layout/focus/session binding; splitting it would thread store actions and shell bindings through the file. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Maximize2, Minimize2, SquareSplitHorizontal, SquareSplitVertical } from "lucide-react";
import { ChatLayoutMenu } from "@/v4/ChatLayoutMenu.js";
import type { WorkspaceHeaderMenuEntry } from "@/WorkspaceHeaderSections/WorkspaceToolsMenu.js";
import type {
  GitChangeSourceId,
  GitRepositorySummary,
  OrvletProvider,
  OrvletTaskChangeSummary,
} from "@orvlet/shared";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { AssistantPreviewCardsAutoOpenRequest } from "@/lib/assistantPreviewCards.js";
import type { OpenAutomationsMain } from "@/lib/taskNavigationHistory.js";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import type {
  OpenScopedSubagentSideTabRequest,
  OpenBackgroundBashSideTabRequest,
  OpenScopedSubagentDirectorySideTabRequest,
  OpenSelectionSideChatRequest,
  OpenScopedPlanDetailSideTabRequest,
  OpenScopedWorkflowArtifactSideTabRequest,
  OpenScopedWorkflowRunSideTabRequest,
  OpenScopedWorkflowActorSessionSideTabRequest,
  OpenScopedWorkflowRunDirectorySideTabRequest,
  OpenScopedWorkflowWorkspaceSideTabRequest,
  SyncSubagentSessionTabsRequest,
} from "@/lib/workspaceSidePane.js";
import { logger } from "@/logger.js";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";
import { announce } from "@/lib/liveAnnouncer.js";
import {
  computePaneRects,
  effectiveMaximizedPaneId,
  paneMovedAnnouncement,
  resolveToggleMaximizedPaneId,
  swapPaneLeaves,
} from "@/v4/splitViewCommands.js";
import {
  collectNumericDividers,
  paneRectToRectExpr,
  projectBottomLeafRect,
  projectTopLeafRect,
  resolveFullWidthBottom,
} from "@/v4/paneFullWidthProjection.js";
import { focusPaneComposer, useSplitViewCommands } from "@/v4/useSplitViewCommands.js";
import {
  effectiveFocusedPaneId,
  findBottomSplitForPane,
  MAX_WORKBENCH_PANES,
  paneWorkspaceKey,
  usePaneLayoutStore,
  splitPaneAtSide,
  V4_PRIMARY_PANE_ID,
  withPaneBottomSpan,
  type PaneBinding,
  type PaneLayoutNode,
  type PaneSplitSide,
  type PaneWorkspaceScope,
} from "@/v4/paneLayoutStore.js";
import { collectWorkbenchLayout, dividerStyle, SPLIT_VAR_PREFIX } from "@/v4/workbenchLayout.js";
import { WorkbenchLeafPane, type WorkbenchShellBinding } from "@/v4/WorkbenchPane.js";
import { WorkbenchSplitDivider } from "@/v4/WorkbenchSplitDivider.js";
import type { ConversationDropTargetController } from "@/v4/composer/conversationDropTarget.js";
import type {
  ChatSearchResultHighlightRequest,
  ChatViewSummaryPanelVariant,
  ConversationFindMatchState,
} from "@/v4/legacyChatViewTypes.js";
import {
  closeWorkbenchGroupPane,
  selectWorkbenchGroupActiveBinding,
  selectWorkbenchGroupPaneBinding,
  useWorkbenchGroupStore,
  type WorkbenchSessionBinding,
} from "@/v4/workbenchGroupStore.js";
import type { WorkbenchSessionDragPayload } from "@/v4/workbenchDragDrop.js";
import {
  canPlaceWorkbenchSessionInSplit,
  placeWorkbenchSessionInSplit,
  type WorkbenchSessionTarget,
} from "@/v4/workbenchSessionPlacement.js";

/**
 * View ▸ Split View "New Session" beside a session group (specs/desktop-windows.md): the draft pane
 * lives only in this window's memory until its first message makes it a regular group pane.
 */
interface GroupDraftPane {
  readonly groupId: string;
  readonly anchorPaneId: string;
  readonly side: PaneSplitSide;
  readonly scope: PaneWorkspaceScope;
  readonly focused: boolean;
  /** Split-down width chosen for this draft; carried into the group split on bind. */
  readonly spanFull?: boolean;
}

const PANE_ANCHOR_ATTRIBUTE = "data-v4-pane-anchor";

/**
 * One stable portal anchor per pane id (specs/desktop-windows.md, "Moving panes
 * by drag"): React remounts a leaf whose portal container changes or that
 * crosses between inline rendering and the full-width host portal, losing the
 * pane's mounted content (composer draft, scroll). The anchor itself never
 * changes identity, so the leaf stays mounted while the anchor element is
 * moved between the conversation column and the shell's full-width host.
 * `display: contents` keeps the pane's absolute rect resolving against the
 * host element that currently holds the anchor.
 */
function getOrCreatePaneAnchor(
  anchors: Map<string, HTMLDivElement>,
  paneId: string,
): HTMLDivElement {
  let anchor = anchors.get(paneId);
  if (!anchor) {
    anchor = document.createElement("div");
    anchor.setAttribute(PANE_ANCHOR_ATTRIBUTE, paneId);
    anchor.style.display = "contents";
    anchors.set(paneId, anchor);
  }
  return anchor;
}

function previousPaneAnchorSibling(anchor: HTMLDivElement): Element | null {
  let sibling = anchor.previousElementSibling;
  while (sibling && !sibling.hasAttribute(PANE_ANCHOR_ATTRIBUTE)) {
    sibling = sibling.previousElementSibling;
  }
  return sibling;
}

function dragPayloadSessionTarget(payload: WorkbenchSessionDragPayload): WorkbenchSessionTarget {
  return {
    workspacePath: payload.workspacePath,
    ...(payload.workspaceIdentity?.trim() ? { workspaceIdentity: payload.workspaceIdentity } : {}),
    ...(payload.remoteSessionId ? { remoteSessionId: payload.remoteSessionId } : {}),
    sessionId: payload.sessionId,
  };
}

interface V4WorkspaceChatAreaProps {
  /** DOM placement only; the workbench retains all layout state and commands. */
  layoutControlsTarget?: HTMLElement | null;
  /** Labeled layout actions surfaced in the workspace header's More menu at narrow widths (< 980px). */
  onLayoutMoreEntriesChange?: (entries: WorkspaceHeaderMenuEntry[]) => void;
  /**
   * Shell-owned full-width bottom host (specs/desktop-windows.md, "Split-down
   * width"): bottom leaves of a span:"full" column split portal here under their
   * stable pane ids. Absent hosts render every leaf pane-locally.
   */
  fullWidthBottomHost?: HTMLElement | null;
  /** Reports the projected bottom boundary (body-height fraction) or null. */
  onFullWidthBottomProjectionChange?: (boundary: number | null) => void;
  workspacePath: string;
  workspaceIdentity?: string;
  /** Whether the pane runs inside the desktop app (not the Web / remote-control UI). */
  isDesktop?: boolean;
  readOnly?: boolean;
  /** When Settings is opened with cover=false, hidden Panes do not consume a Composer request. */
  foregroundEnabled?: boolean;
  remoteSessionId?: string;
  /** primary pane's connected CLI session (with a selected activeTaskId); null = draft. */
  sessionId: string | null;
  activeSelectionSideChatSessionId?: string | null;
  provider?: OrvletProvider;
  /** primary pane createSession/fork has a chosen route (handleSelectTask). */
  onSessionCreated?: (sessionId: string) => void;
  /** primary pane returns to draft after the session is removed (shell's new draft). */
  onSessionDeleted?: () => void;
  /**
   * The draft composer's contextHeader (m5: workspace menu + Git branch,
   * only sent to the primary pane—drafts in the remaining panes do not carry the shell workspace exchange.
   */
  draftComposerHeader?: ReactNode;
  /** Optional footer rendered below the draft composer shell (starter prompt chips, tips). */
  draftComposerFooter?: ReactNode;
  /** Table Less Design title bar reuses the main design composer's drop controller. */
  onPrimaryDraftDropTargetControllerChange?: (
    controller: ConversationDropTargetController | null,
  ) => void;
  gitSummary?: GitRepositorySummary | null;
  gitDirtyFileCount?: number;
  gitWorktreeReviewSourceId?: GitChangeSourceId | null;
  gitWorktreeChangeSummary?: { added: number; removed: number } | null;
  activeTaskChangeSummary?: OrvletTaskChangeSummary | null;
  summaryPanelVariantOverride?: ChatViewSummaryPanelVariant | null;
  onSummaryPanelVariantOverrideChange?: (variant: ChatViewSummaryPanelVariant | null) => void;
  onRefreshGit?: () => void;
  onOpenGitReview?: (sourceId?: GitChangeSourceId) => void;
  onPaneActiveSessionChange?: (scope: PaneWorkspaceScope, sessionId: string) => void;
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
  onOpenWorkflowArtifact?: (request: OpenScopedWorkflowArtifactSideTabRequest) => void;
  onOpenWorkflowRunDirectory?: (request: OpenScopedWorkflowRunDirectorySideTabRequest) => void;
  onOpenWorkflowActorSession?: (request: OpenScopedWorkflowActorSessionSideTabRequest) => void;
  onOpenWorkflowWorkspace?: (request: OpenScopedWorkflowWorkspaceSideTabRequest) => void;
  conversationFindQuery?: string;
  conversationFindActiveIndex?: number;
  conversationFindNavigationRequestId?: number;
  onConversationFindMatchStateChange?: (state: ConversationFindMatchState) => void;
  searchResultHighlightRequest?: ChatSearchResultHighlightRequest | null;
  onSearchResultHighlightDone?: (requestId: number) => void;
}

/**
 * Split-screen workspace main chat area: multiple panes across workspaces in the Workshop
 *
 * - Layout: paneLayoutStore's binary split tree → absolutely positioned rects (proportions driven by CSS variables);
 *   leaves are rendered (key = paneId); split/closed panes do not survive.
 * - Data: each pane has a V4PaneConversationProvider; it is connected through
 *   workspaceConnectionRegistry, which reuses connections by endpoint+workspaceKey
 *   (panes in the same workspace share one transport + SessionDataLayer).
 * - primary pane is connected along activeTaskId (shell props, changed by workspace tab);
 *   the remaining panes are connected to paneLayoutStore, with their own workspaceScope, persisted per tab.
 * - Focus shortcuts (Esc stop)/add-to-chat only target the focused pane.
 * - Restore guards: each restoredUnvalidated pane is verified through its scope's sessions-index.
 */
export function V4WorkspaceChatArea({
  layoutControlsTarget,
  onLayoutMoreEntriesChange,
  fullWidthBottomHost,
  onFullWidthBottomProjectionChange,
  workspacePath,
  workspaceIdentity,
  isDesktop = false,
  readOnly: requestedReadOnly = false,
  foregroundEnabled = true,
  remoteSessionId,
  sessionId,
  activeSelectionSideChatSessionId = null,
  provider,
  onSessionCreated,
  onSessionDeleted,
  draftComposerHeader,
  draftComposerFooter,
  onPrimaryDraftDropTargetControllerChange,
  gitSummary,
  gitDirtyFileCount,
  gitWorktreeReviewSourceId,
  gitWorktreeChangeSummary,
  activeTaskChangeSummary,
  summaryPanelVariantOverride,
  onSummaryPanelVariantOverrideChange,
  onRefreshGit,
  onOpenGitReview,
  onPaneActiveSessionChange,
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
}: V4WorkspaceChatAreaProps) {
  const readOnly = requestedReadOnly || isTaskWindow();
  const shellWorkspaceKey = workspaceIdentity?.trim() || workspacePath;
  // The selector returns store references/original values; unchanged values do not trigger re-rendering.
  const paneRoot = usePaneLayoutStore((state) => state.root);
  const paneBindings = usePaneLayoutStore((state) => state.panes);
  const paneFocusedPaneId = usePaneLayoutStore((state) => effectiveFocusedPaneId(state));
  // zustand action references are stable.
  const splitPaneAction = usePaneLayoutStore((state) => state.splitPane);
  const closePaneAction = usePaneLayoutStore((state) => state.closePane);
  const confirmRestoredPaneSessionAction = usePaneLayoutStore(
    (state) => state.confirmRestoredPaneSession,
  );
  const focusPaneAction = usePaneLayoutStore((state) => state.focusPane);
  const bindPaneSessionAction = usePaneLayoutStore((state) => state.bindPaneSession);
  const setSplitRatioAction = usePaneLayoutStore((state) => state.setSplitRatio);
  const setSplitSpanAction = usePaneLayoutStore((state) => state.setSplitSpan);
  const resetPaneLayoutAction = usePaneLayoutStore((state) => state.resetToPrimaryPane);
  const activeGroup = useWorkbenchGroupStore((state) =>
    state.activeGroupId ? (state.groups[state.activeGroupId] ?? null) : null,
  );
  const focusGroupPaneAction = useWorkbenchGroupStore((state) => state.focusPane);
  const closeGroupPaneAction = useWorkbenchGroupStore((state) => state.closePane);
  const confirmRestoredGroupPaneSessionAction = useWorkbenchGroupStore(
    (state) => state.confirmRestoredPaneSession,
  );
  const bindGroupPaneSessionAction = useWorkbenchGroupStore((state) => state.bindPaneSession);
  const setGroupSplitRatioAction = useWorkbenchGroupStore((state) => state.setSplitRatio);
  const promotePaneLayoutToGroupAction = useWorkbenchGroupStore(
    (state) => state.promotePaneLayoutToGroup,
  );
  const splitGroupSessionAction = useWorkbenchGroupStore((state) => state.splitSessionIntoGroup);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const paneAnchorsRef = useRef<Map<string, HTMLDivElement>>(new Map());

  const [groupDraft, setGroupDraft] = useState<GroupDraftPane | null>(null);
  const groupDraftLayout = useMemo(() => {
    if (!activeGroup || !groupDraft || groupDraft.groupId !== activeGroup.id) {
      return null;
    }
    const base = {
      root: activeGroup.root,
      panes: activeGroup.panes as Readonly<Record<string, PaneBinding>>,
      focusedPaneId: activeGroup.focusedPaneId,
    };
    const next = splitPaneAtSide(
      base,
      groupDraft.anchorPaneId,
      groupDraft.side,
      {
        workspaceScope: groupDraft.scope,
        sessionId: null,
      },
      groupDraft.spanFull ? { spanFull: true } : undefined,
    );
    return next === base
      ? null
      : { root: next.root, panes: next.panes, draftPaneId: next.focusedPaneId };
  }, [activeGroup, groupDraft]);
  useEffect(() => {
    // A group switch, a closed group or a full layout discards the empty draft.
    if (groupDraft && !groupDraftLayout) {
      setGroupDraft(null);
    }
  }, [groupDraft, groupDraftLayout]);

  const root: PaneLayoutNode = groupDraftLayout?.root ?? activeGroup?.root ?? paneRoot;
  const panes: Readonly<Record<string, PaneBinding>> =
    groupDraftLayout?.panes ?? activeGroup?.panes ?? paneBindings;
  const focusedPaneId =
    groupDraftLayout && groupDraft?.focused
      ? groupDraftLayout.draftPaneId
      : (activeGroup?.focusedPaneId ?? paneFocusedPaneId);
  const layout = useMemo(() => collectWorkbenchLayout(root), [root]);
  // Maximized pane (specs/desktop-windows.md): transient host view state. It only ever applies
  // to the focused pane, so focusing another pane restores the layout by derivation; a change
  // of the layout's pane set drops the stale id.
  const [maximizedPaneId, setMaximizedPaneId] = useState<string | null>(null);
  const effectiveMaximized = effectiveMaximizedPaneId(root, maximizedPaneId);
  const maximizedPane = effectiveMaximized === focusedPaneId ? effectiveMaximized : null;
  const leafIdsKey = layout.leaves.map((leaf) => leaf.paneId).join("\u0000");
  const leafIdsKeyRef = useRef(leafIdsKey);
  useEffect(() => {
    if (leafIdsKeyRef.current !== leafIdsKey) {
      leafIdsKeyRef.current = leafIdsKey;
      setMaximizedPaneId(null);
    }
  }, [leafIdsKey]);
  // Full-width bottom projection (specs/desktop-windows.md): derived only from the
  // effective root; the shell host decides whether bottom leaves portal out. A maximized
  // pane fills this area instead, so the projection (and its host sizing) stands down.
  const fullBottom = useMemo(() => resolveFullWidthBottom(root), [root]);
  const fullBottomActive = Boolean(fullBottom && fullWidthBottomHost) && maximizedPane === null;
  const projectedLeafRects = useMemo(
    () => (fullBottomActive ? computePaneRects(root) : null),
    [fullBottomActive, root],
  );
  const fullBottomBoundary = fullBottomActive ? (fullBottom?.boundary ?? null) : null;
  // Layout phase, not passive (row 1609): the shell sizes its top/bottom
  // containers from this boundary, so it must be known before the commit
  // that reveals or hides the host paints (Chat <-> Code passes the host as
  // null while Code alone is shown). A passive report paints one frame at
  // the old sizes — bottom pane clipped — then jumps.
  useLayoutEffect(() => {
    onFullWidthBottomProjectionChange?.(fullBottomBoundary);
  }, [fullBottomBoundary, onFullWidthBottomProjectionChange]);
  const shellSessionOwnedBySplitPane = useMemo(() => {
    if (activeGroup || !sessionId) {
      return false;
    }
    return Object.values(paneBindings).some(
      (binding) =>
        binding.sessionId === sessionId &&
        paneWorkspaceKey(binding.workspaceScope) === shellWorkspaceKey,
    );
  }, [activeGroup, paneBindings, sessionId, shellWorkspaceKey]);
  // primary draft has no sessionId of its own; it adopts the shell's active session.
  // The session may have been moved to the right-side pane, so I can no longer send this sessionId to primary.
  const primaryPaneSessionId = shellSessionOwnedBySplitPane ? null : sessionId;

  // Link-related: the store value changes only on submit (pointerup/Restore); drawing is written straight to CSS variables by separate lines.
  const containerStyle = useMemo<CSSProperties>(() => {
    const style: Record<string, string> = {};
    for (const divider of layout.dividers) {
      style[`${SPLIT_VAR_PREFIX}${divider.splitId}`] = String(divider.ratio);
    }
    return style as CSSProperties;
  }, [layout]);

  const paneCount = layout.leaves.length;
  const showFocusIndicator = paneCount > 1;
  const canSplit =
    isDesktop &&
    foregroundEnabled &&
    !isTaskWindow() &&
    !readOnly &&
    paneCount < MAX_WORKBENCH_PANES;

  const shellScope = useMemo<PaneWorkspaceScope>(
    () => ({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
    }),
    [remoteSessionId, workspacePath, workspaceIdentity],
  );
  const placementShellBinding = useMemo<WorkbenchSessionBinding | null>(
    () =>
      primaryPaneSessionId ? { workspaceScope: shellScope, sessionId: primaryPaneSessionId } : null,
    [primaryPaneSessionId, shellScope],
  );

  const shell = useMemo<WorkbenchShellBinding>(
    () => ({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
      isDesktop,
      readOnly,
      sessionId: primaryPaneSessionId,
      // primaryPaneSessionId in active task being split pane when it is taken, it is intentionally empty
      // Support dialogue routing is still to be retained shell the real active task id.
      activeSessionId: sessionId,
      activeSelectionSideChatSessionId,
      provider,
      onSessionCreated,
      onSessionDeleted,
      draftComposerHeader,
      draftComposerFooter,
      onPrimaryDraftDropTargetControllerChange,
      gitSummary,
      gitDirtyFileCount,
      gitWorktreeReviewSourceId,
      gitWorktreeChangeSummary,
      activeTaskChangeSummary: primaryPaneSessionId ? activeTaskChangeSummary : null,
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
      conversationFindQuery,
      conversationFindActiveIndex,
      conversationFindNavigationRequestId,
      onConversationFindMatchStateChange,
      searchResultHighlightRequest,
      onSearchResultHighlightDone,
    }),
    [
      workspacePath,
      workspaceIdentity,
      remoteSessionId,
      isDesktop,
      readOnly,
      primaryPaneSessionId,
      activeSelectionSideChatSessionId,
      provider,
      onSessionCreated,
      onSessionDeleted,
      draftComposerHeader,
      draftComposerFooter,
      onPrimaryDraftDropTargetControllerChange,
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
      conversationFindQuery,
      conversationFindActiveIndex,
      conversationFindNavigationRequestId,
      onConversationFindMatchStateChange,
      searchResultHighlightRequest,
      onSearchResultHighlightDone,
    ],
  );

  const resolvePaneSessionBinding = useMemo(
    () =>
      (paneId: string): WorkbenchSessionBinding | null => {
        if (activeGroup) {
          return selectWorkbenchGroupPaneBinding(activeGroup, paneId);
        }
        if (paneId === V4_PRIMARY_PANE_ID) {
          return primaryPaneSessionId
            ? { workspaceScope: shellScope, sessionId: primaryPaneSessionId }
            : null;
        }
        const binding = paneBindings[paneId];
        return binding?.sessionId
          ? {
              workspaceScope: binding.workspaceScope,
              sessionId: binding.sessionId,
              ...(binding.readOnly ? { readOnly: true } : {}),
            }
          : null;
      },
    [activeGroup, paneBindings, primaryPaneSessionId, shellScope],
  );

  const syncShellActiveSession = useCallback(
    (binding: WorkbenchSessionBinding | null) => {
      if (!binding || binding.readOnly) {
        return;
      }
      // readOnly subagent pane Only workbench View the inside, not the left side
      // task Navigation objectives; rewrite shell activeTaskId It will make the left bright/Optimistic task wrongly child.
      onPaneActiveSessionChange?.(binding.workspaceScope, binding.sessionId);
    },
    [onPaneActiveSessionChange],
  );

  const handleFocusRequest = useMemo(
    () => (paneId: string) => {
      if (groupDraftLayout && paneId === groupDraftLayout.draftPaneId) {
        setGroupDraft((draft) => (draft && !draft.focused ? { ...draft, focused: true } : draft));
        return;
      }
      if (groupDraft?.focused) {
        setGroupDraft((draft) => (draft ? { ...draft, focused: false } : draft));
      }
      if (activeGroup) {
        focusGroupPaneAction(activeGroup.id, paneId);
      } else {
        focusPaneAction(paneId);
      }
      syncShellActiveSession(resolvePaneSessionBinding(paneId));
    },
    [
      activeGroup,
      focusGroupPaneAction,
      focusPaneAction,
      groupDraft?.focused,
      groupDraftLayout,
      resolvePaneSessionBinding,
      syncShellActiveSession,
    ],
  );

  const handleClosePane = useMemo(
    () => (paneId: string) => {
      if (groupDraftLayout && paneId === groupDraftLayout.draftPaneId) {
        setGroupDraft(null);
        return;
      }
      if (activeGroup) {
        const nextGroup = closeWorkbenchGroupPane(activeGroup, paneId);
        const nextActiveBinding =
          activeGroup.focusedPaneId === paneId
            ? nextGroup
              ? selectWorkbenchGroupActiveBinding(nextGroup)
              : paneId === V4_PRIMARY_PANE_ID
                ? null
                : activeGroup.primaryBinding
            : null;
        closeGroupPaneAction(activeGroup.id, paneId);
        // close store Only responsible for the layout collapse; if closed pane It is focused pane,
        // shell activeTaskId Must return to navigable after closure session, Can’t stop being closed session.
        syncShellActiveSession(nextActiveBinding);
      } else {
        const nextActiveBinding =
          focusedPaneId === paneId && primaryPaneSessionId
            ? { workspaceScope: shellScope, sessionId: primaryPaneSessionId }
            : null;
        closePaneAction(paneId);
        syncShellActiveSession(nextActiveBinding);
      }
    },
    [
      activeGroup,
      closeGroupPaneAction,
      closePaneAction,
      groupDraftLayout,
      focusedPaneId,
      primaryPaneSessionId,
      shellScope,
      syncShellActiveSession,
    ],
  );

  const handleConfirmRestoredSession = useMemo(
    () => (paneId: string) => {
      if (activeGroup) {
        confirmRestoredGroupPaneSessionAction(activeGroup.id, paneId);
      } else {
        confirmRestoredPaneSessionAction(paneId);
      }
    },
    [activeGroup, confirmRestoredGroupPaneSessionAction, confirmRestoredPaneSessionAction],
  );

  const handleCommitSplitRatio = useMemo(
    () => (splitId: string, ratio: number) => {
      if (activeGroup) {
        setGroupSplitRatioAction(activeGroup.id, splitId, ratio);
      } else {
        setSplitRatioAction(splitId, ratio);
      }
    },
    [activeGroup, setGroupSplitRatioAction, setSplitRatioAction],
  );

  const handleBindSession = useMemo(
    () => (paneId: string, createdSessionId: string) => {
      if (
        activeGroup &&
        groupDraft &&
        groupDraftLayout &&
        paneId === groupDraftLayout.draftPaneId
      ) {
        // The first message of the in-memory draft: it becomes a group pane at the same position
        // (the group allocates the same pane id from the same tree, so the pane is not remounted).
        splitGroupSessionAction(groupDraft.anchorPaneId, groupDraft.side, {
          workspaceScope: groupDraft.scope,
          sessionId: createdSessionId,
        });
        if (groupDraft.spanFull && groupDraft.side === "down") {
          // Carry the chosen width into the group split at the same position.
          const groupId = groupDraft.groupId;
          useWorkbenchGroupStore.setState((state) => {
            const group = state.groups[groupId];
            if (!group) return state;
            const nextRoot = withPaneBottomSpan(group.root, group.focusedPaneId, true);
            return nextRoot === group.root
              ? state
              : {
                  groups: {
                    ...state.groups,
                    [groupId]: { ...group, root: nextRoot, updatedAt: Date.now() },
                  },
                };
          });
        }
        setGroupDraft(null);
        return true;
      }
      if (activeGroup) {
        bindGroupPaneSessionAction(activeGroup.id, paneId, createdSessionId);
        return true;
      }
      if (paneId === V4_PRIMARY_PANE_ID) {
        const sourceLayout = usePaneLayoutStore.getState();
        if (Object.keys(sourceLayout.panes).length > 0) {
          // draft primary Not in itself paneLayout.panes In the first accepted If only let
          // shell Remember the new session, focus is connected secondary will cover shell activeTaskId,
          // primary Lost the identity and returned draft. First of all, the new session as primaryBinding
          // The atomic upgrade is visible layout, then synchronized from the upper layer shell active, Two of pane It is stable owner.
          const promoted = promotePaneLayoutToGroupAction(
            { workspaceScope: shellScope, sessionId: createdSessionId },
            sourceLayout,
          );
          if (promoted) {
            resetPaneLayoutAction();
            logger.info("[v4-workbench] primary draft promoted to session group", {
              createdSessionId,
              workspaceKey: paneWorkspaceKey(shellScope),
            });
          }
        }
        return true;
      }
      bindPaneSessionAction(paneId, createdSessionId);
      if (!sessionId) {
        return false;
      }
      // non- primary draft The first will be new session; In this moment directly
      // Rewrite shell activeTaskId, primary pane Still by shell.sessionId to drive,
      // Showing new on the right side session. Take the present first paneLayout Increased to group,
      // using primaryBinding fixed origin session, Again allowed shell active Follow the new pane.
      const promoted = promotePaneLayoutToGroupAction(
        { workspaceScope: shellScope, sessionId },
        usePaneLayoutStore.getState(),
      );
      if (promoted) {
        // promotion is arranged owner Transfer, not duplicate after copy. group It has been complete
        // workspace scope/binding Consumed immediately source, Avoid updating or group GC Old time split and resurrection.
        resetPaneLayoutAction();
      }
      return promoted;
    },
    [
      activeGroup,
      bindGroupPaneSessionAction,
      bindPaneSessionAction,
      groupDraft,
      groupDraftLayout,
      splitGroupSessionAction,
      promotePaneLayoutToGroupAction,
      resetPaneLayoutAction,
      sessionId,
      shellScope,
    ],
  );

  const canDropSession = useCallback(
    (payload: WorkbenchSessionDragPayload) => {
      return canPlaceWorkbenchSessionInSplit(
        placementShellBinding,
        dragPayloadSessionTarget(payload),
        { mode: "drag", side: "right" },
      );
    },
    [placementShellBinding],
  );

  const handleDropSession = useCallback(
    (paneId: string, side: PaneSplitSide, payload: WorkbenchSessionDragPayload) => {
      placeWorkbenchSessionInSplit(placementShellBinding, dragPayloadSessionTarget(payload), {
        anchorPaneId: paneId,
        mode: "drag",
        side,
      });
    },
    [placementShellBinding],
  );

  // View ▸ Split View (specs/desktop-windows.md): not in task windows or on the web.
  const paneHasSession = useCallback(
    (paneId: string) =>
      paneId === V4_PRIMARY_PANE_ID
        ? Boolean(activeGroup?.primaryBinding ?? primaryPaneSessionId)
        : Boolean(panes[paneId]?.sessionId),
    [activeGroup?.primaryBinding, panes, primaryPaneSessionId],
  );
  const focusedPaneScope = useMemo<PaneWorkspaceScope>(() => {
    if (focusedPaneId === V4_PRIMARY_PANE_ID) {
      return activeGroup?.primaryBinding.workspaceScope ?? shellScope;
    }
    return panes[focusedPaneId]?.workspaceScope ?? shellScope;
  }, [activeGroup?.primaryBinding.workspaceScope, focusedPaneId, panes, shellScope]);
  const handleSplitPane = useCallback(
    (
      paneId: string,
      direction: "row" | "column",
      scope: PaneWorkspaceScope,
      spanFull?: boolean,
    ) => {
      if (!canSplit) return;
      const binding = paneId === V4_PRIMARY_PANE_ID ? activeGroup?.primaryBinding : panes[paneId];
      if (binding?.readOnly) return;
      const side = direction === "row" ? "right" : "down";
      if (activeGroup) {
        if (groupDraftLayout) {
          // One in-memory draft per group: focus it instead of adding another.
          handleFocusRequest(groupDraftLayout.draftPaneId);
          focusPaneComposer(containerRef.current, groupDraftLayout.draftPaneId);
          return;
        }
        setGroupDraft({
          groupId: activeGroup.id,
          anchorPaneId: paneId,
          side,
          scope,
          focused: true,
          ...(spanFull && direction === "column" ? { spanFull: true } : {}),
        });
        return;
      }
      splitPaneAction(paneId, direction, scope, spanFull && direction === "column");
    },
    [activeGroup, canSplit, panes, groupDraftLayout, handleFocusRequest, splitPaneAction],
  );
  const handleSplitNewSession = useCallback(
    (side: "right" | "down", spanFull?: boolean) =>
      handleSplitPane(
        focusedPaneId,
        side === "right" ? "row" : "column",
        focusedPaneScope,
        spanFull,
      ),
    [focusedPaneId, focusedPaneScope, handleSplitPane],
  );
  const handleToggleBottomSpan = useCallback(
    (paneId: string) => {
      const bottom = findBottomSplitForPane(root, paneId);
      if (!bottom) return;
      const nextFull = !bottom.spanFull;
      if (activeGroup) {
        const groupId = activeGroup.id;
        useWorkbenchGroupStore.setState((state) => {
          const group = state.groups[groupId];
          if (!group) return state;
          const nextRoot = withPaneBottomSpan(group.root, paneId, nextFull);
          return nextRoot === group.root
            ? state
            : {
                groups: {
                  ...state.groups,
                  [groupId]: { ...group, root: nextRoot, updatedAt: Date.now() },
                },
              };
        });
        return;
      }
      if (groupDraftLayout) {
        return;
      }
      setSplitSpanAction(bottom.splitId, nextFull);
    },
    [activeGroup, groupDraftLayout, root, setSplitSpanAction],
  );
  const focusedBottomSpan = useMemo<"full" | "local" | null>(() => {
    const bottom = findBottomSplitForPane(root, focusedPaneId);
    return bottom ? (bottom.spanFull ? "full" : "local") : null;
  }, [focusedPaneId, root]);
  const handleToggleFocusedBottomSpan = useCallback(() => {
    handleToggleBottomSpan(focusedPaneId);
  }, [focusedPaneId, handleToggleBottomSpan]);
  const handleToggleMaximizedPane = useCallback(() => {
    setMaximizedPaneId((current) => resolveToggleMaximizedPaneId(root, focusedPaneId, current));
  }, [focusedPaneId, root]);
  const handleFocusPaneCommand = useCallback(
    (paneId: string) => {
      handleFocusRequest(paneId);
      focusPaneComposer(containerRef.current, paneId);
    },
    [handleFocusRequest],
  );
  const handleSwapPanes = useCallback(
    (a: string, b: string) => {
      const moved: { root: PaneLayoutNode | null } = { root: null };
      if (activeGroup) {
        const groupId = activeGroup.id;
        useWorkbenchGroupStore.setState((state) => {
          const group = state.groups[groupId];
          const nextRoot = group ? swapPaneLeaves(group.root, a, b) : null;
          if (!group || !nextRoot || nextRoot === group.root) return state;
          moved.root = nextRoot;
          return {
            groups: {
              ...state.groups,
              [groupId]: { ...group, root: nextRoot, updatedAt: Date.now() },
            },
          };
        });
      } else {
        usePaneLayoutStore.setState((state) => {
          const nextRoot = swapPaneLeaves(state.root, a, b);
          if (nextRoot === state.root) return state;
          moved.root = nextRoot;
          return { root: nextRoot };
        });
      }
      const announcement = moved.root ? paneMovedAnnouncement(moved.root, a) : null;
      if (announcement) announce(announcement, "polite");
    },
    [activeGroup],
  );
  const handleKeepOnlyPane = useCallback(
    (paneId: string) => {
      const binding = panes[paneId];
      if (!binding?.sessionId) {
        return;
      }
      const keptBinding: WorkbenchSessionBinding = {
        workspaceScope: binding.workspaceScope,
        sessionId: binding.sessionId,
      };
      if (activeGroup) {
        closeGroupPaneAction(activeGroup.id, V4_PRIMARY_PANE_ID);
      } else {
        resetPaneLayoutAction();
      }
      syncShellActiveSession(keptBinding);
    },
    [activeGroup, closeGroupPaneAction, panes, resetPaneLayoutAction, syncShellActiveSession],
  );
  const splitMenuState = useSplitViewCommands({
    enabled: isDesktop && foregroundEnabled && !isTaskWindow(),
    canCreate:
      !readOnly &&
      !(focusedPaneId === V4_PRIMARY_PANE_ID
        ? activeGroup?.primaryBinding.readOnly
        : panes[focusedPaneId]?.readOnly),
    root,
    focusedPaneId,
    canMove: !groupDraftLayout,
    paneHasSession,
    newSession: handleSplitNewSession,
    focusPane: handleFocusPaneCommand,
    swapPanes: handleSwapPanes,
    closePane: handleClosePane,
    keepOnly: handleKeepOnlyPane,
    toggleMaximizedPane: handleToggleMaximizedPane,
  });

  // Anchors left in the shell-owned full-width host would outlive this area.
  useLayoutEffect(() => {
    const anchors = paneAnchorsRef.current;
    return () => {
      for (const anchor of anchors.values()) anchor.remove();
    };
  }, []);
  // Move each pane's anchor to its current host (conversation column or the
  // full-width host) in leaf order. Anchors whose host and order are already
  // correct stay put, so unrelated layout commits never move pane DOM.
  useLayoutEffect(() => {
    const anchors = paneAnchorsRef.current;
    const livePaneIds = new Set(layout.leaves.map((leaf) => leaf.paneId));
    for (const [paneId, anchor] of anchors) {
      if (!livePaneIds.has(paneId)) {
        anchor.remove();
        anchors.delete(paneId);
      }
    }
    const bottomIds = new Set(fullBottom?.bottomPaneIds ?? []);
    const desiredByTarget = new Map<HTMLElement, HTMLDivElement[]>();
    for (const leaf of layout.leaves) {
      const anchor = anchors.get(leaf.paneId);
      if (!anchor) continue;
      const target =
        fullBottomActive && bottomIds.has(leaf.paneId) && fullWidthBottomHost
          ? fullWidthBottomHost
          : containerRef.current;
      if (!target) continue;
      const desired = desiredByTarget.get(target) ?? [];
      desired.push(anchor);
      desiredByTarget.set(target, desired);
    }
    for (const [target, desired] of desiredByTarget) {
      let previous: HTMLDivElement | null = null;
      for (const anchor of desired) {
        const currentPrevious =
          anchor.parentElement === target ? previousPaneAnchorSibling(anchor) : undefined;
        if (currentPrevious !== previous) {
          if (previous) {
            previous.after(anchor);
          } else {
            const firstAnchor = target.querySelector(
              `:scope > [${PANE_ANCHOR_ATTRIBUTE}]`,
            );
            if (firstAnchor && firstAnchor !== anchor) {
              firstAnchor.before(anchor);
            } else {
              target.appendChild(anchor);
            }
          }
        }
        previous = anchor;
      }
    }
  }, [fullBottom, fullBottomActive, fullWidthBottomHost, layout]);

  const bottomPaneIdSet = new Set(fullBottom?.bottomPaneIds ?? []);
  const numericDividers = fullBottomActive ? collectNumericDividers(root) : [];
  const pct = (value: number) => `${Math.min(1, Math.max(0, value)) * 100}%`;
  const renderLeaf = (leaf: (typeof layout.leaves)[number]) => {
    const projected = projectedLeafRects?.get(leaf.paneId);
    const isBottomLeaf = fullBottomActive && bottomPaneIdSet.has(leaf.paneId);
    const isMaximizedLeaf = maximizedPane !== null && leaf.paneId === maximizedPane;
    const rect =
      maximizedPane !== null
        ? isMaximizedLeaf
          ? { left: "0%", top: "0%", width: "100%", height: "100%" }
          : leaf.rect
        : fullBottomActive && projected && fullBottom
          ? paneRectToRectExpr(
              isBottomLeaf
                ? projectBottomLeafRect(projected, fullBottom)
                : projectTopLeafRect(projected, fullBottom.boundary),
            )
          : leaf.rect;
    const bottomSplit = findBottomSplitForPane(root, leaf.paneId);
    const element = (
        <WorkbenchLeafPane
          key={leaf.paneId}
          paneId={leaf.paneId}
          rect={rect}
          // Settings Only take workspace established as inert, Pane So far retained focused=true,
          // Consumed in a hidden state Plugin Trying one-time pre-fill. visibility integrated focus after that,
          // Request will only be returned workspace Really interactive Composer of consumption.
          focused={foregroundEnabled && focusedPaneId === leaf.paneId}
          showFocusIndicator={showFocusIndicator}
          canSplit={canSplit}
          shellWorkspaceKey={shellWorkspaceKey}
          binding={leaf.paneId === V4_PRIMARY_PANE_ID ? null : (panes[leaf.paneId] ?? null)}
          primaryBinding={
            leaf.paneId === V4_PRIMARY_PANE_ID ? (activeGroup?.primaryBinding ?? null) : null
          }
          shell={shell}
          onFocusRequest={handleFocusRequest}
          onSplit={layoutControlsTarget ? undefined : handleSplitPane}
          bottomSpan={bottomSplit ? (bottomSplit.spanFull ? "full" : "local") : undefined}
          onToggleBottomSpan={handleToggleBottomSpan}
          onClosePane={handleClosePane}
          onConfirmRestoredSession={handleConfirmRestoredSession}
          onBindSession={handleBindSession}
          onPaneActiveSessionChange={onPaneActiveSessionChange}
          canMovePane={paneCount > 1 && !groupDraftLayout}
          onSwapPane={handleSwapPanes}
          canDropSession={canDropSession}
          onDropSession={handleDropSession}
          hidden={maximizedPane !== null && !isMaximizedLeaf}
        />
    );
    // Every leaf renders through its stable anchor; the placement effect
    // above moves the anchor between the conversation column and the
    // full-width host, so crossing that boundary never remounts the pane.
    if (typeof document === "undefined") return element;
    return createPortal(
      element,
      getOrCreatePaneAnchor(paneAnchorsRef.current, leaf.paneId),
      leaf.paneId,
    );
  };
  const renderProjectedDivider = (divider: (typeof numericDividers)[number]) => {
    if (!fullBottom) return null;
    const isFullDivider = divider.splitId === fullBottom.splitId;
    const inBottom =
      isFullDivider ||
      (divider.direction === "column"
        ? divider.boundary > fullBottom.boundary
        : divider.crossStart >= fullBottom.boundary);
    let style: CSSProperties;
    if (isFullDivider) {
      style = {
        top: 0,
        left: 0,
        width: "100%",
        height: "9px",
        transform: "translateY(-50%)",
      };
    } else if (!inBottom && divider.direction === "row") {
      const topRect = projectTopLeafRect(
        { x: 0, y: divider.crossStart, width: 0, height: divider.crossLength },
        fullBottom.boundary,
      );
      style = {
        left: pct(divider.boundary),
        top: pct(topRect.y),
        height: pct(topRect.height),
        width: "9px",
        transform: "translateX(-50%)",
      };
    } else if (!inBottom) {
      style = {
        top: pct(divider.boundary / fullBottom.boundary),
        left: pct(divider.crossStart),
        width: pct(divider.crossLength),
        height: "9px",
        transform: "translateY(-50%)",
      };
    } else if (divider.direction === "row") {
      const bottomRect = projectBottomLeafRect(
        { x: divider.boundary, y: divider.crossStart, width: 0, height: divider.crossLength },
        fullBottom,
      );
      style = {
        left: pct(bottomRect.x),
        top: pct(bottomRect.y),
        height: pct(bottomRect.height),
        width: "9px",
        transform: "translateX(-50%)",
      };
    } else {
      const bottomRect = projectBottomLeafRect(
        { x: divider.crossStart, y: divider.boundary, width: divider.crossLength, height: 0 },
        fullBottom,
      );
      style = {
        top: pct(bottomRect.y),
        left: pct(bottomRect.x),
        width: pct(bottomRect.width),
        height: "9px",
        transform: "translateY(-50%)",
      };
    }
    const element = (
      <WorkbenchSplitDivider
        key={divider.splitId}
        containerRef={containerRef}
        splitId={divider.splitId}
        direction={divider.direction}
        ratio={divider.ratio}
        regionFraction={
          divider.direction === "column" && fullBottom.boundary > 0
            ? divider.regionFraction / fullBottom.boundary
            : divider.regionFraction
        }
        style={style}
        onCommitRatio={handleCommitSplitRatio}
      />
    );
    return inBottom && fullWidthBottomHost ? createPortal(element, fullWidthBottomHost) : element;
  };

  const layoutSplitDisabledReason =
    paneCount >= MAX_WORKBENCH_PANES
      ? "Close a pane before splitting again. Up to four chat panes can be open."
      : "This chat is read-only. Select a writable chat to split it.";
  const handleSplitNewSessionRef = useRef(handleSplitNewSession);
  handleSplitNewSessionRef.current = handleSplitNewSession;
  const handleToggleMaximizedPaneRef = useRef(handleToggleMaximizedPane);
  handleToggleMaximizedPaneRef.current = handleToggleMaximizedPane;

  useEffect(() => {
    if (!onLayoutMoreEntriesChange) return undefined;
    if (!isDesktop || !foregroundEnabled || isTaskWindow()) {
      onLayoutMoreEntriesChange([]);
      return undefined;
    }
    const entries: WorkspaceHeaderMenuEntry[] = [
      {
        id: "layout-split-right",
        label: "Split chat right",
        icon: SquareSplitHorizontal,
        onSelect: () => {
          if (splitMenuState.canSplit) handleSplitNewSessionRef.current("right");
        },
        ...(!splitMenuState.canSplit ? { disabledReason: layoutSplitDisabledReason } : {}),
      },
      {
        id: "layout-split-down",
        label: "Split chat down",
        icon: SquareSplitVertical,
        onSelect: () => {
          if (splitMenuState.canSplit) handleSplitNewSessionRef.current("down");
        },
        ...(!splitMenuState.canSplit ? { disabledReason: layoutSplitDisabledReason } : {}),
      },
      ...(splitMenuState.canToggleMaximized
        ? [
            {
              id: "layout-maximize-toggle",
              label: maximizedPane !== null ? "Restore panes" : "Maximize pane",
              icon: maximizedPane !== null ? Minimize2 : Maximize2,
              active: maximizedPane !== null,
              onSelect: () => handleToggleMaximizedPaneRef.current(),
            },
          ]
        : []),
    ];
    onLayoutMoreEntriesChange(entries);
    return () => onLayoutMoreEntriesChange([]);
  }, [
    onLayoutMoreEntriesChange,
    isDesktop,
    foregroundEnabled,
    splitMenuState.canSplit,
    splitMenuState.canToggleMaximized,
    maximizedPane,
    layoutSplitDisabledReason,
  ]);

  return (
    <div
      ref={containerRef}
      style={containerStyle}
      data-v4-full-width-bottom={fullBottomActive ? fullBottom?.splitId : undefined}
      className="relative h-full min-h-0 w-full"
    >
      {layoutControlsTarget && isDesktop && foregroundEnabled && !isTaskWindow()
        ? createPortal(
            <ChatLayoutMenu
              canSplit={splitMenuState.canSplit}
              disabledReason={layoutSplitDisabledReason}
              onSplit={handleSplitNewSession}
              focusedBottomSpan={focusedBottomSpan}
              onToggleFocusedBottomSpan={handleToggleFocusedBottomSpan}
              canToggleMaximized={splitMenuState.canToggleMaximized}
              maximized={maximizedPane !== null}
              onToggleMaximized={handleToggleMaximizedPane}
            />,
            layoutControlsTarget,
          )
        : null}
      {layout.leaves.map(renderLeaf)}
      {maximizedPane !== null
        ? null
        : fullBottomActive
          ? numericDividers.map(renderProjectedDivider)
          : layout.dividers.map((divider) => (
            <WorkbenchSplitDivider
              key={divider.splitId}
              containerRef={containerRef}
              splitId={divider.splitId}
              direction={divider.direction}
              ratio={divider.ratio}
              regionFraction={divider.regionFraction}
              style={dividerStyle(divider)}
              onCommitRatio={handleCommitSplitRatio}
            />
          ))}
    </div>
  );
}
