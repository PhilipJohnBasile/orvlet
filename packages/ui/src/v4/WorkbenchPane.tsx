/* oxlint-disable eslint(max-lines) -- WorkbenchLeafPane intentionally keeps pane focus, the per-pane provider, the restore guard and the session drop target together; splitting them would scatter the DnD/focus/session wiring across files and make it unstable, so they stay co-located instead of being separated by responsibility. */
// Shared sheet pane: focus outer shell + per-pane data interface + render back to host = V4WorkspaceChatArea.
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { TID_V4_PANE_SHELL, testId } from "@orvlet/shared";
import type {
  GitChangeSourceId,
  GitRepositorySummary,
  OrvletProvider,
  OrvletTaskChangeSummary,
} from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { useServices } from "@/hooks/useServices.js";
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
  OpenScopedWorkflowActorSessionSideTabRequest,
  OpenScopedWorkflowArtifactSideTabRequest,
  OpenScopedWorkflowRunSideTabRequest,
  OpenScopedWorkflowRunDirectorySideTabRequest,
  OpenScopedWorkflowWorkspaceSideTabRequest,
  SyncSubagentSessionTabsRequest,
} from "@/lib/workspaceSidePane.js";
import { SessionPane } from "@/v4/SessionPane.js";
import type { PaneWorkspaceBadge } from "@/v4/ConversationHeader.js";
import type { ConversationDropTargetController } from "@/v4/composer/conversationDropTarget.js";
import { V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";
import {
  paneWorkspaceKey,
  V4_PRIMARY_PANE_ID,
  type PaneBinding,
  type PaneSplitSide,
  type PaneWorkspaceScope,
  type SplitDirection,
} from "@/v4/paneLayoutStore.js";
import type { WorkbenchSessionBinding } from "@/v4/workbenchGroupStore.js";
import {
  canSwapPaneOnDrop,
  clearActiveWorkbenchPaneDragPayload,
  getActiveWorkbenchPaneDragPayload,
  parseWorkbenchPaneDragPayload,
  parseWorkbenchSessionDragPayload,
  serializeWorkbenchPaneDragPayload,
  setActiveWorkbenchPaneDragPayload,
  WORKBENCH_PANE_DRAG_MIME,
  resolveWorkbenchDropSide,
  type WorkbenchSessionDragPayload,
} from "@/v4/workbenchDragDrop.js";
import { registerWorkbenchPointerDropTarget } from "@/v4/workbenchPointerDragDrop.js";
import {
  cancelWorkbenchPanePointerDrag,
  finishWorkbenchPanePointerDrag,
  registerWorkbenchPanePointerDropTarget,
  updateWorkbenchPanePointerDrag,
} from "@/v4/workbenchPanePointerDrag.js";
import {
  acquireSessionsIndex,
  releaseSessionsIndex,
  type SessionsIndexScope,
} from "@/v4/sessionsIndexRegistry.js";
import { rectStyle, type RectExpr } from "@/v4/workbenchLayout.js";
import type {
  ChatSearchResultHighlightRequest,
  ChatViewSummaryPanelVariant,
  ConversationFindMatchState,
} from "@/v4/legacyChatViewTypes.js";

interface ChatPaneShellProps {
  containerRef?: (element: HTMLDivElement | null) => void;
  paneId: string;
  focused: boolean;
  /** A single pane does not paint the focus box while laid out (no disambiguation; avoid visual noise). */
  showFocusIndicator: boolean;
  onFocusRequest: (paneId: string) => void;
  /** Absolutely positioned rect (computed from the layout calc expression). */
  style: CSSProperties;
  dropSide?: PaneSplitSide | null;
  /** A dragged pane hovering this pane: dropping swaps the two leaves. */
  swapPreview?: boolean;
  onDragOver?: (event: DragEvent<HTMLDivElement>) => void;
  onDragLeave?: (event: DragEvent<HTMLDivElement>) => void;
  onDrop?: (event: DragEvent<HTMLDivElement>) => void;
  children: ReactNode;
  restoredUnvalidated?: boolean;
  /** Another pane is maximized: stay mounted, invisible and inert (specs/desktop-windows.md). */
  hidden?: boolean;
}

const DROP_PREVIEW_STYLE: CSSProperties = {
  backgroundColor: "color-mix(in oklab, var(--color-brand) 14%, transparent)",
  boxShadow: "inset 0 0 0 1px color-mix(in oklab, var(--color-brand) 34%, transparent)",
};

const INACTIVE_PANE_OVERLAY_STYLE: CSSProperties = {
  backgroundColor: "color-mix(in oklab, var(--color-background) 34%, transparent)",
  backdropFilter: "brightness(0.94) saturate(0.94)",
};

function dropPreviewClassName(side: PaneSplitSide): string {
  switch (side) {
    case "left":
      return "left-1 top-1 bottom-1 w-1/2";
    case "right":
      return "right-1 top-1 bottom-1 w-1/2";
    case "up":
      return "left-1 right-1 top-1 h-1/2";
    case "down":
      return "left-1 right-1 bottom-1 h-1/2";
  }
}

/**
 * Focus boundary: clicking/focusing anywhere inside the pane → focus moves to the pane (capture, without interfering with the tree).
 * memo + stable re-render: switching focus only toggles data-focused/frame name and does not touch the pane's content tree.
 */
const ChatPaneShell = memo(function ChatPaneShell({
  containerRef,
  paneId,
  focused,
  showFocusIndicator,
  onFocusRequest,
  style,
  dropSide,
  swapPreview = false,
  onDragOver,
  onDragLeave,
  onDrop,
  children,
  restoredUnvalidated = false,
  hidden = false,
}: ChatPaneShellProps) {
  const handleFocusRequest = useCallback(() => {
    onFocusRequest(paneId);
  }, [onFocusRequest, paneId]);

  return (
    <div
      ref={containerRef}
      data-testid={testId(TID_V4_PANE_SHELL, paneId)}
      data-pane-id={paneId}
      data-focused={focused ? "true" : "false"}
      data-restored-unvalidated={restoredUnvalidated ? "true" : "false"}
      data-pane-hidden={hidden ? "true" : "false"}
      aria-hidden={hidden || undefined}
      inert={hidden || undefined}
      onPointerDownCapture={handleFocusRequest}
      onFocusCapture={handleFocusRequest}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      style={style}
      className={cn(
        "absolute flex min-h-0 min-w-0 flex-col",
        showFocusIndicator && focused && "ring-1 ring-inset ring-[var(--color-brand)]",
      )}
    >
      {showFocusIndicator && !focused ? (
        <div
          aria-hidden="true"
          data-v4-pane-inactive-overlay="true"
          style={INACTIVE_PANE_OVERLAY_STYLE}
          className="pointer-events-none absolute inset-0 z-30 rounded-md transition-[background-color,backdrop-filter]"
        />
      ) : null}
      {swapPreview ? (
        <div className="pointer-events-none absolute inset-0 z-50">
          <div
            aria-hidden="true"
            data-v4-pane-swap-preview="true"
            style={DROP_PREVIEW_STYLE}
            className="absolute inset-1 rounded-md transition-[background-color,box-shadow]"
          />
        </div>
      ) : null}
      {dropSide ? (
        <div className="pointer-events-none absolute inset-0 z-50">
          <div
            aria-hidden="true"
            style={DROP_PREVIEW_STYLE}
            className={cn(
              "absolute rounded-md transition-[background-color,box-shadow]",
              dropPreviewClassName(dropSide),
            )}
          />
        </div>
      ) : null}
      {children}
    </div>
  );
});

interface PaneRestoredGuardProps {
  paneId: string;
  scope: PaneWorkspaceScope;
  sessionId: string;
  onConfirmed: (paneId: string) => void;
  onMissing: (paneId: string) => void;
}

/**
 * Tolerant recovery (sustained recovery) for a per-pane panic: a session restored from localStorage may point to a deleted session
 * (removed during a previous run or in another window). The pane's own scoped sessions-index (by
 * endpoint + workspaceKey) is the source-of-truth snapshot (workspaceId only afterward
 * existence check): present → clear restoredUnvalidated; removed → closePane collapses gracefully.
 * No need for useWorkspaceSessionsIndexItems — their aggregated memo in
 * the subscribe effect before the empty store would wrongly judge the computed set as "loaded and missing"; subscribe directly to the registry store,
 * and subscription errors / remote endpoint absent (meaning reject) are not judged; the pane is kept as
 * error / waiting for connection, falling back to the pane retrying on its own, not an error.
 * Must be mounted within V4PaneConversationProvider: useServices takes the pane's own accessor
 * (a remote pane uses the remote connection's sessions-index, not the local host).
 */
function PaneRestoredGuard({
  paneId,
  scope,
  sessionId,
  onConfirmed,
  onMissing,
}: PaneRestoredGuardProps) {
  const services = useServices();
  const agentService = services.orvletAgentService;
  const { workspacePath, workspaceIdentity, remoteSessionId } = scope;

  useEffect(() => {
    if (!agentService) {
      return;
    }
    const indexScope: SessionsIndexScope = {
      workspaceKey: paneWorkspaceKey({ workspacePath, workspaceIdentity }),
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      ...(remoteSessionId ? { endpointKey: remoteSessionId } : {}),
    };
    const store = acquireSessionsIndex(indexScope, agentService);
    let disposed = false;
    let settled = false;
    const evaluate = () => {
      if (disposed || settled || store.getState().workspaceId === null) {
        return;
      }
      settled = true;
      const exists = store.getSessions().some((summary) => summary.sessionId === sessionId);
      if (exists) {
        onConfirmed(paneId);
      } else {
        onMissing(paneId);
      }
    };
    const unsubscribe = store.subscribe(evaluate);
    evaluate();
    return () => {
      disposed = true;
      unsubscribe();
      releaseSessionsIndex(indexScope, store);
    };
  }, [
    agentService,
    paneId,
    sessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    onConfirmed,
    onMissing,
  ]);

  return null;
}

/** The primary pane's shell is linked on the side (activeTaskId selection + fallback, not paneLayoutStore). */
export interface WorkbenchShellBinding {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  /** Whether the pane runs inside the desktop app (not the Web / remote-control UI). */
  isDesktop?: boolean;
  readOnly?: boolean;
  sessionId: string | null;
  /** The task actually activated by the shell; when a split pane takes over, the active task does not equal the primary sessionId at that moment. */
  activeSessionId?: string | null;
  activeSelectionSideChatSessionId?: string | null;
  provider?: OrvletProvider;
  onSessionCreated?: (sessionId: string) => void;
  onSessionDeleted?: () => void;
  draftComposerHeader?: ReactNode;
  draftComposerFooter?: ReactNode;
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

interface WorkbenchLeafPaneProps {
  paneId: string;
  rect: RectExpr;
  focused: boolean;
  showFocusIndicator: boolean;
  canSplit: boolean;
  shellWorkspaceKey: string;
  /** Connection of a non-primary pane; null for the primary (which uses the shell connection). */
  binding: PaneBinding | null;
  /** The explicit connection of the primary pane in the session workbench group; null when there is no group. */
  primaryBinding?: WorkbenchSessionBinding | null;
  shell: WorkbenchShellBinding;
  onFocusRequest: (paneId: string) => void;
  onSplit?: (
    paneId: string,
    direction: SplitDirection,
    scope: PaneWorkspaceScope,
    spanFull?: boolean,
  ) => void;
  /** This pane's width as an open bottom pane; absent when not a bottom pane. */
  bottomSpan?: "full" | "local";
  onToggleBottomSpan?: (paneId: string) => void;
  onClosePane: (paneId: string) => void;
  onConfirmRestoredSession: (paneId: string) => void;
  onBindSession: (paneId: string, sessionId: string) => boolean | void;
  onPaneActiveSessionChange?: (scope: PaneWorkspaceScope, sessionId: string) => void;
  /** Dragging panes to swap is available (more than one pane, no draft group lock). */
  canMovePane?: boolean;
  onSwapPane?: (sourcePaneId: string, targetPaneId: string) => void;
  canDropSession?: (payload: WorkbenchSessionDragPayload) => boolean;
  onDropSession?: (
    paneId: string,
    side: PaneSplitSide,
    payload: WorkbenchSessionDragPayload,
  ) => void;
  /** Another pane is maximized: stay mounted, invisible and inert (specs/desktop-windows.md). */
  hidden?: boolean;
}

function workspaceBadgeFor(scope: PaneWorkspaceScope): PaneWorkspaceBadge {
  const label = scope.workspacePath.split(/[\\/]/).filter(Boolean).pop() ?? scope.workspacePath;
  return {
    label,
    workspacePath: scope.workspacePath,
    remote: Boolean(scope.workspaceIdentity || scope.remoteSessionId),
  };
}

export function WorkbenchLeafPane({
  paneId,
  rect,
  focused,
  showFocusIndicator,
  canSplit,
  shellWorkspaceKey,
  binding,
  primaryBinding,
  shell,
  onFocusRequest,
  onSplit,
  bottomSpan,
  onToggleBottomSpan,
  onClosePane,
  onConfirmRestoredSession,
  onBindSession,
  onPaneActiveSessionChange,
  canMovePane = false,
  onSwapPane,
  canDropSession,
  onDropSession,
  hidden = false,
}: WorkbenchLeafPaneProps) {
  const [dropSide, setDropSide] = useState<PaneSplitSide | null>(null);
  const [swapPreview, setSwapPreview] = useState(false);
  const isPrimary = paneId === V4_PRIMARY_PANE_ID;
  const isGroupPrimary = isPrimary && Boolean(primaryBinding);
  const scope = useMemo<PaneWorkspaceScope>(() => {
    if (!isPrimary && binding) {
      return binding.workspaceScope;
    }
    if (isPrimary && primaryBinding) {
      return primaryBinding.workspaceScope;
    }
    return {
      workspacePath: shell.workspacePath,
      ...(shell.workspaceIdentity ? { workspaceIdentity: shell.workspaceIdentity } : {}),
      ...(shell.remoteSessionId ? { remoteSessionId: shell.remoteSessionId } : {}),
    };
  }, [
    isPrimary,
    binding,
    primaryBinding,
    shell.workspacePath,
    shell.workspaceIdentity,
    shell.remoteSessionId,
  ]);

  const style = useMemo(
    () => (hidden ? { ...rectStyle(rect), visibility: "hidden" as const } : rectStyle(rect)),
    [hidden, rect],
  );

  const handleSplitRight = useCallback(() => {
    onSplit?.(paneId, "row", scope);
  }, [onSplit, paneId, scope]);
  const handleSplitDown = useCallback(() => {
    onSplit?.(paneId, "column", scope);
  }, [onSplit, paneId, scope]);
  const handleSplitDownFullWidth = useCallback(() => {
    onSplit?.(paneId, "column", scope, true);
  }, [onSplit, paneId, scope]);
  const handleToggleBottomSpan = useCallback(() => {
    onToggleBottomSpan?.(paneId);
  }, [onToggleBottomSpan, paneId]);
  const handleClosePane = useCallback(() => {
    onClosePane(paneId);
  }, [onClosePane, paneId]);
  const handleSessionDeleted = useCallback(() => {
    if (isGroupPrimary) {
      // When the group primary is removed, only the layout is closed; the shell indicates that the session should be deleted.
      // accepted: the group must first be dissolved, then the shell is handed back to the current workspace draft; secondary
      // Only the normal session identity cannot be hidden here.
      handleClosePane();
      shell.onSessionDeleted?.();
      return;
    }
    if (isPrimary) {
      shell.onSessionDeleted?.();
      return;
    }
    handleClosePane();
  }, [handleClosePane, isGroupPrimary, isPrimary, shell.onSessionDeleted]);
  const handleBindSession = useCallback(
    (createdSessionId: string) => {
      const shouldSyncShellActive = onBindSession(paneId, createdSessionId) !== false;
      if (shouldSyncShellActive) {
        onPaneActiveSessionChange?.(scope, createdSessionId);
      }
    },
    [onBindSession, onPaneActiveSessionChange, paneId, scope],
  );
  const handleSessionCreated = useCallback(
    (createdSessionId: string) => {
      if (isPrimary && !primaryBinding) {
        // primary draft: there is already a traction session; it cannot merely update the shell.
        // must first give workbench The hosts take draft pane The place is connected and takes over the entire layout; otherwise afterwards
        // focus secondary will be written shell activeTaskId, primary Because there is no independence binding Returning draft.
        onBindSession(paneId, createdSessionId);
        shell.onSessionCreated?.(createdSessionId);
        return;
      }
      handleBindSession(createdSessionId);
    },
    [handleBindSession, isPrimary, onBindSession, paneId, primaryBinding, shell.onSessionCreated],
  );
  const handlePaneDragStart = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (!canMovePane || !onSwapPane) {
        return;
      }
      const payload = { kind: "orvlet/pane", paneId } as const;
      setActiveWorkbenchPaneDragPayload(payload);
      event.dataTransfer.setData(
        WORKBENCH_PANE_DRAG_MIME,
        serializeWorkbenchPaneDragPayload(payload),
      );
      event.dataTransfer.effectAllowed = "move";
    },
    [canMovePane, onSwapPane, paneId],
  );
  const handlePaneDragEnd = useCallback(() => {
    clearActiveWorkbenchPaneDragPayload();
    setSwapPreview(false);
  }, []);
  // Pointer transport for the grip (specs/desktop-windows.md): a real mouse/pen/touch
  // drag past a small threshold hit-tests whole pane rects; release swaps through the
  // same onSwapPane transition and focus follows the moved pane, like the HTML5 drag.
  const handlePanePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (!canMovePane || !onSwapPane || (event.pointerType === "mouse" && event.button !== 0)) {
        return;
      }
      const startX = event.clientX;
      const startY = event.clientY;
      const pointerId = event.pointerId;
      // The grip is also HTML5-draggable; a native drag session would swallow the
      // pointerup this transport needs, so the pointer gesture claims the press first
      // and the element's draggable state is restored when the gesture ends.
      const handleElement = event.currentTarget;
      const wasDraggable = handleElement.draggable;
      if (wasDraggable) {
        handleElement.draggable = false;
      }
      let dragging = false;
      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        if (wasDraggable) {
          handleElement.draggable = true;
        }
      };
      const onMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) {
          return;
        }
        if (!dragging) {
          if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 4) {
            return;
          }
          dragging = true;
          setActiveWorkbenchPaneDragPayload({ kind: "orvlet/pane", paneId });
        }
        updateWorkbenchPanePointerDrag(paneId, moveEvent.clientX, moveEvent.clientY);
      };
      const onUp = (upEvent: PointerEvent) => {
        if (upEvent.pointerId !== pointerId) {
          return;
        }
        cleanup();
        if (dragging) {
          finishWorkbenchPanePointerDrag(paneId, upEvent.clientX, upEvent.clientY);
        }
        clearActiveWorkbenchPaneDragPayload();
      };
      const onCancel = (cancelEvent: PointerEvent) => {
        if (cancelEvent.pointerId !== pointerId) {
          return;
        }
        cleanup();
        cancelWorkbenchPanePointerDrag();
        clearActiveWorkbenchPaneDragPayload();
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
    },
    [canMovePane, onSwapPane, paneId],
  );
  const handleDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      // A dragged pane swaps with this one (never with itself); it takes precedence
      // over a session drag, whose payload is a different MIME type.
      const panePayload =
        parseWorkbenchPaneDragPayload(event.dataTransfer) ??
        (Array.from(event.dataTransfer.types ?? []).includes(WORKBENCH_PANE_DRAG_MIME)
          ? getActiveWorkbenchPaneDragPayload()
          : null);
      if (panePayload) {
        if (canMovePane && onSwapPane && canSwapPaneOnDrop(panePayload.paneId, paneId)) {
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = "move";
          setSwapPreview(true);
        } else {
          // No-drop state: no preview and no preventDefault, so the drop never fires.
          setSwapPreview(false);
        }
        return;
      }
      if (!onDropSession || !canSplit) {
        return;
      }
      const payload = parseWorkbenchSessionDragPayload(event.dataTransfer);
      if (!payload || (canDropSession && !canDropSession(payload))) {
        setDropSide(null);
        return;
      }
      const side = resolveWorkbenchDropSide(
        event.currentTarget.getBoundingClientRect(),
        event.clientX,
        event.clientY,
      );
      if (!side) {
        setDropSide(null);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "copy";
      setDropSide(side);
    },
    [canDropSession, canMovePane, canSplit, onDropSession, onSwapPane, paneId],
  );
  const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
    const relatedTarget = event.relatedTarget;
    if (relatedTarget instanceof Node && event.currentTarget.contains(relatedTarget)) {
      return;
    }
    setDropSide(null);
    setSwapPreview(false);
  }, []);
  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      const panePayload = parseWorkbenchPaneDragPayload(event.dataTransfer);
      setSwapPreview(false);
      if (panePayload) {
        clearActiveWorkbenchPaneDragPayload();
        if (canMovePane && onSwapPane && canSwapPaneOnDrop(panePayload.paneId, paneId)) {
          event.preventDefault();
          event.stopPropagation();
          onSwapPane(panePayload.paneId, paneId);
          // Focus follows the moved pane.
          onFocusRequest(panePayload.paneId);
        }
        return;
      }
      if (!onDropSession || !canSplit) {
        setDropSide(null);
        return;
      }
      const payload = parseWorkbenchSessionDragPayload(event.dataTransfer);
      const side =
        dropSide ??
        resolveWorkbenchDropSide(
          event.currentTarget.getBoundingClientRect(),
          event.clientX,
          event.clientY,
        );
      setDropSide(null);
      if (!payload || !side || (canDropSession && !canDropSession(payload))) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onDropSession(paneId, side, payload);
    },
    [canDropSession, canMovePane, canSplit, dropSide, onDropSession, onFocusRequest, onSwapPane, paneId],
  );
  const pointerDropTargetRef = useRef<HTMLDivElement | null>(null);
  const setPointerDropTargetRef = useCallback((element: HTMLDivElement | null) => {
    pointerDropTargetRef.current = element;
  }, []);
  useEffect(() => {
    const element = pointerDropTargetRef.current;
    if (!element || !onDropSession || !canSplit) {
      return undefined;
    }
    return registerWorkbenchPointerDropTarget(element, {
      canDrop: (payload) => !canDropSession || canDropSession(payload),
      onPreview: setDropSide,
      onDrop: (side, payload) => onDropSession(paneId, side, payload),
    });
  }, [canDropSession, canSplit, onDropSession, paneId]);
  useEffect(() => {
    const element = pointerDropTargetRef.current;
    if (!element || !canMovePane || !onSwapPane) {
      return undefined;
    }
    return registerWorkbenchPanePointerDropTarget(paneId, element, {
      onPreview: setSwapPreview,
      onDrop: (sourcePaneId) => {
        if (!canSwapPaneOnDrop(sourcePaneId, paneId)) {
          return;
        }
        onSwapPane(sourcePaneId, paneId);
        onFocusRequest(sourcePaneId);
      },
    });
  }, [canMovePane, onFocusRequest, onSwapPane, paneId]);

  if (!isPrimary && !binding) {
    // sanitize/Migration is guaranteed primary The leaves must be connected; here is the transfer momental defense rendering.
    return null;
  }

  const isShellWorkspace = paneWorkspaceKey(scope) === shellWorkspaceKey;
  const sessionId = isPrimary
    ? (primaryBinding?.sessionId ?? shell.sessionId)
    : (binding?.sessionId ?? null);
  const readOnly = Boolean(
    (isPrimary ? primaryBinding?.readOnly : binding?.readOnly) ||
    (isShellWorkspace && shell.readOnly),
  );
  const shouldUseShellStatusPanel = isShellWorkspace;
  const paneSearchResultHighlightRequest =
    sessionId === shell.searchResultHighlightRequest?.taskId
      ? shell.searchResultHighlightRequest
      : null;

  return (
    <ChatPaneShell
      containerRef={setPointerDropTargetRef}
      paneId={paneId}
      focused={focused}
      showFocusIndicator={showFocusIndicator}
      onFocusRequest={onFocusRequest}
      style={style}
      dropSide={dropSide}
      swapPreview={swapPreview}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      restoredUnvalidated={Boolean((isPrimary ? primaryBinding : binding)?.restoredUnvalidated)}
      hidden={hidden}
    >
      <V4PaneConversationProvider scope={scope}>
        {(isPrimary ? primaryBinding : binding)?.restoredUnvalidated && sessionId ? (
          <PaneRestoredGuard
            paneId={paneId}
            scope={scope}
            sessionId={sessionId}
            onConfirmed={onConfirmRestoredSession}
            onMissing={onClosePane}
          />
        ) : null}
        <SessionPane
          paneId={paneId}
          compactDraftLayout={rect.width !== "100%" || rect.height !== "100%"}
          readOnly={readOnly}
          sessionId={sessionId}
          activeSelectionSideChatSessionId={resolvePaneActiveSelectionSideChatSessionId(
            sessionId,
            shell.activeSessionId ?? shell.sessionId,
            shell.activeSelectionSideChatSessionId,
          )}
          workspacePath={scope.workspacePath}
          workspaceIdentity={scope.workspaceIdentity}
          remoteSessionId={scope.remoteSessionId}
          isDesktop={shell.isDesktop}
          provider={isPrimary && isShellWorkspace ? shell.provider : undefined}
          onSessionCreated={handleSessionCreated}
          onSessionDeleted={handleSessionDeleted}
          focused={focused}
          onSplitRight={canSplit && !readOnly && onSplit ? handleSplitRight : undefined}
          onSplitDown={canSplit && !readOnly && onSplit ? handleSplitDown : undefined}
          onSplitDownFullWidth={
            canSplit && !readOnly && onSplit ? handleSplitDownFullWidth : undefined
          }
          bottomSpan={bottomSpan}
          onToggleBottomSpan={
            bottomSpan && onToggleBottomSpan ? handleToggleBottomSpan : undefined
          }
          onClosePane={isPrimary ? undefined : handleClosePane}
          onPaneDragStart={canMovePane && onSwapPane ? handlePaneDragStart : undefined}
          onPaneDragEnd={canMovePane && onSwapPane ? handlePaneDragEnd : undefined}
          onPanePointerDown={canMovePane && onSwapPane ? handlePanePointerDown : undefined}
          workspaceBadge={!isPrimary && !isShellWorkspace ? workspaceBadgeFor(scope) : undefined}
          draftComposerHeader={isPrimary && !primaryBinding ? shell.draftComposerHeader : undefined}
          draftComposerFooter={isPrimary && !primaryBinding ? shell.draftComposerFooter : undefined}
          onDropTargetControllerChange={
            isPrimary && !primaryBinding
              ? shell.onPrimaryDraftDropTargetControllerChange
              : undefined
          }
          gitSummary={shouldUseShellStatusPanel ? shell.gitSummary : undefined}
          gitDirtyFileCount={shouldUseShellStatusPanel ? shell.gitDirtyFileCount : undefined}
          gitWorktreeReviewSourceId={
            shouldUseShellStatusPanel ? shell.gitWorktreeReviewSourceId : undefined
          }
          gitWorktreeChangeSummary={
            shouldUseShellStatusPanel ? shell.gitWorktreeChangeSummary : undefined
          }
          activeTaskChangeSummary={isPrimary ? shell.activeTaskChangeSummary : undefined}
          summaryPanelVariantOverride={
            shouldUseShellStatusPanel ? shell.summaryPanelVariantOverride : undefined
          }
          onSummaryPanelVariantOverrideChange={
            shouldUseShellStatusPanel ? shell.onSummaryPanelVariantOverrideChange : undefined
          }
          onRefreshGit={shouldUseShellStatusPanel ? shell.onRefreshGit : undefined}
          onOpenGitReview={shouldUseShellStatusPanel ? shell.onOpenGitReview : undefined}
          onOpenBrowserUrl={shell.onOpenBrowserUrl}
          onOpenAutomationsMain={shell.onOpenAutomationsMain}
          onOpenCodeViewer={shell.onOpenCodeViewer}
          onAutoOpenAssistantPptx={shell.onAutoOpenAssistantPptx}
          onOpenFileLink={shell.onOpenFileLink}
          onOpenSubagentSession={shell.onOpenSubagentSession}
          onOpenBackgroundBash={shell.onOpenBackgroundBash}
          onOpenSubagentDirectory={shell.onOpenSubagentDirectory}
          onSyncSubagentSessionTabs={shell.onSyncSubagentSessionTabs}
          onOpenSelectionSideChat={shell.onOpenSelectionSideChat}
          onOpenPlanDetail={shell.onOpenPlanDetail}
          onOpenWorkflowRun={shell.onOpenWorkflowRun}
          onOpenWorkflowArtifact={shell.onOpenWorkflowArtifact}
          onOpenWorkflowRunDirectory={shell.onOpenWorkflowRunDirectory}
          onOpenWorkflowActorSession={shell.onOpenWorkflowActorSession}
          onOpenWorkflowWorkspace={shell.onOpenWorkflowWorkspace}
          conversationFindQuery={focused ? shell.conversationFindQuery : ""}
          conversationFindActiveIndex={focused ? (shell.conversationFindActiveIndex ?? -1) : -1}
          conversationFindNavigationRequestId={
            focused ? (shell.conversationFindNavigationRequestId ?? 0) : 0
          }
          onConversationFindMatchStateChange={
            focused ? shell.onConversationFindMatchStateChange : undefined
          }
          searchResultHighlightRequest={paneSearchResultHighlightRequest}
          onSearchResultHighlightDone={shell.onSearchResultHighlightDone}
        />
      </V4PaneConversationProvider>
    </ChatPaneShell>
  );
}

function resolvePaneActiveSelectionSideChatSessionId(
  paneSessionId: string | null,
  shellActiveSessionId: string | null,
  activeSelectionSideChatSessionId: string | null | undefined,
): string | null {
  return paneSessionId && paneSessionId === shellActiveSessionId
    ? (activeSelectionSideChatSessionId ?? null)
    : null;
}
