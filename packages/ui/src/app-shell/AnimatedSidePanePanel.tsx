/* eslint-disable max-lines -- Side pane currently aggregates tabs, browser/git/code-viewer; a full split requires continuing to advance the pane's functional boundaries. */
import { useExperimentalWorkspaceTools } from "@/hooks/useSettingService.js";
import { SidePaneEdgeRail } from "@/app-shell/SidePaneEdgeRail.js";
import { buildRailClusters, useEdgeRailStore } from "@/lib/edgeRail.js";
import { announce } from "@/lib/liveAnnouncer.js";
import { useAppKeyboard } from "@/hooks/useAppKeyboard.js";
import {
  arrangementUnavailableReason,
  cycleGroupRegion,
  reorderTarget,
} from "@/lib/sidePaneKeyboard.js";
import { joinGroupTitle, paneMenuLabel } from "@/lib/paneMenuLabels.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import type { PanelImperativeHandle } from "react-resizable-panels";
import type { IServiceAccessor, TaskOutput } from "@orvlet/services";
import { buildSidePaneOverview, type SidePaneOverviewEntry } from "@/app-shell/sidePaneOverviewModel.js";
import {
  closestCenter,
  DndContext,
  DragOverlay,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { horizontalListSortingStrategy, SortableContext } from "@dnd-kit/sortable";
import type { BrowserViewScreenshotSurfacePreparePayload, GitChangeSourceId } from "@orvlet/shared";
import { PreviewPane } from "@/PreviewPane.js";
import { SidePaneTerminalPane } from "@/SidePaneTerminalPane.js";
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import { WorkspaceSidePaneToggleButton } from "@/WorkspaceSidePaneToggleButton.js";
import { BrowserUseSidePaneContent } from "@/browser-use/BrowserUseSidePaneContent.js";
import { findScreenshotSurfaceTabForRender } from "@/browser-use/useBrowserScreenshotSurfaceRequest.js";
import { HumanBrowserView } from "@/browser-use/HumanBrowserView.js";
import { TakeoverBrowserStrip } from "@/takeover/TakeoverBrowserStrip.js";
import { ScopedErrorBoundary } from "@/ErrorBoundary.js";
import { GitPane } from "@/GitPane.js";
import { FindInFilesPane } from "@/find-in-files/FindInFilesPanel.js";
import { ReviewFlagContext } from "@/review/ReviewFlagContext.js";

const TreemappingPane = lazy(() =>
  import("@/TreemappingPane.js").then((m) => ({ default: m.TreemappingPane })),
);
const WhiteboardPane = lazy(() =>
  import("@/WhiteboardPane.js").then((m) => ({ default: m.WhiteboardPane })),
);
const ModelTrajectoryPane = lazy(() =>
  import("@/ModelTrajectoryPane.js").then((m) => ({ default: m.ModelTrajectoryPane })),
);
const DeveloperToolsPane = lazy(() =>
  import("@/DeveloperToolsPane.js").then((m) => ({ default: m.DeveloperToolsPane })),
);
const RunDebugPane = lazy(() =>
  import("@/run-debug/RunDebugPane.js").then((m) => ({ default: m.RunDebugPane })),
);
const SpecsPane = lazy(() =>
  import("@/specs-tree/SpecsPane.js").then((m) => ({ default: m.SpecsPane })),
);
const NotesPane = lazy(() =>
  import("@/notes/NotesPane.js").then((m) => ({ default: m.NotesPane })),
);
import { cn } from "@/components/lib/utils.js";
import { registerSidePaneCommandTarget, type SidePaneCommand } from "@/lib/sidePaneCommandBridge.js";
import { registerFocusedLocalFile } from "@/root/representedFilename.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { ResizableHandle, ResizablePanel } from "@/components/ui/resizable.js";
import { Tabs, TabsContent, TabsList } from "@/components/ui/tabs.js";
import { SessionActivityBar } from "./SessionActivityBar.js";
import { SidePaneTabOverview } from "@/app-shell/SidePaneTabOverview.js";
import { WorkbenchToolsLanding, type WorkbenchToolAction } from "@/app-shell/WorkbenchToolsLanding.js";
import type { WorkbenchToolSettingsTarget } from "@/app-shell/workbenchToolsLandingModel.js";
import type { ComposerMentionPrefill } from "@/store/orvletSessionStoreTypes.js";
import {
  isSidePaneTabPopoutSupported,
  SidePanePopoutChrome,
  SidePanePopoutChromePortal,
  SidePanePopoutPortal,
  useSidePanePopouts,
} from "@/app-shell/sidePanePopoutPortal.row1390.js";
import { QuickQuoteToolbar } from "@/quick-quote/QuickQuoteToolbar.js";
import { SubagentSessionSidePane } from "@/app-shell/SubagentSessionSidePane.js";
import { SubagentDirectorySidePane } from "@/app-shell/SubagentDirectorySidePane.js";
import { SelectionSideChatPane } from "@/app-shell/SelectionSideChatPane.js";
import type { AuxThreadTabSummary } from "@/app-shell/UnifiedAuxThreadViewer.js";
import { BackgroundBashOutputSidePane } from "@/app-shell/BackgroundBashOutputSidePane.js";
import { PlanDetailSidePane } from "@/app-shell/PlanDetailSidePane.js";
import { WorkflowRunSidePane } from "@/app-shell/WorkflowRunSidePane.js";
import { WorkflowRunDirectorySidePane } from "@/app-shell/WorkflowRunDirectorySidePane.js";
import { WorkflowActorSessionSidePane } from "@/app-shell/WorkflowActorSessionSidePane.js";
import { WorkflowWorkspaceSidePane } from "@/app-shell/WorkflowWorkspaceSidePane.js";
import { WorkflowArtifactSidePane } from "@/app-shell/WorkflowArtifactSidePane.js";
import { BackgroundTasksSidePane } from "@/app-shell/BackgroundTasksSidePane.js";
import { AgentOfficeSidePane, type AgentOfficeRoomsRequest } from "@/app-shell/AgentOfficeSidePane.js";
import { DeviceScreenSidePane } from "@/app-shell/DeviceScreenSidePane.js";
import { requestOpenDeviceScreen } from "@/lib/deviceScreenBridge.js";
import { requestOpenSessionInfo } from "@/lib/sessionInfoBridge.js";
import { SessionInfoSidePane } from "@/session-info/SessionInfoSidePane.js";
import {
  focusSidePaneTabSoon,
  parseSidePaneRegionDropId,
  SidePaneRegionDropArea,
  SidePaneEmptyRegion,
} from "@/app-shell/SidePaneRegionChrome.js";
import {
  resolveSidePaneGroupGeometry,
  sidePaneGroupBarStyle,
  sidePaneGroupContentStyle,
  SidePaneGroupBar,
  SidePaneGroupDivider,
} from "@/app-shell/SidePaneGroupChrome.js";
import {
  resolveSidePaneRegionView,
  hasExplicitSidePaneSplit,
  type SidePaneRegion,
} from "@/lib/sidePaneRegions.js";
import { useSidePaneRegionLayoutStore } from "@/lib/sidePaneRegionLayoutStore.js";
import { BROWSER_TAB_RELOAD_EVENT } from "@/embeddedBrowserHelpers.js";
import {
  getSidePaneTabTitle,
  SidePaneTabDragOverlay,
  sidePaneTabDomIds,
  SortableSidePaneTabTrigger,
} from "@/app-shell/SidePaneTabTrigger.js";
import {
  resolveSidePaneDefaultExpandedWidthPx,
  resolveSidePaneTabsOverflow,
} from "@/app-shell/sidePaneLayout.js";
import {
  resolveAnimatedSidePanePanelLayout,
  resolveOpeningContentLockWidthPx,
  resolveOpenTabLauncherItemIds,
  shouldOfferSelectionSideConversation,
  shouldRenderPreviewPaneHeavyContent,
  type OpenTabLauncherItemId,
} from "@/app-shell/animatedSidePanePanelModel.js";
import type { BrowserNavigationRequest, RecentClosedSidePaneTab } from "@/hooks/useAppPanels.js";
import { useDeveloperToolsVisibility } from "@/hooks/useDeveloperToolsVisibility.js";
import { useOptionalPlatform, usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { formatTaskRelativeTime } from "@/lib/taskListItemPresentation.js";
import {
  shouldMountSidePaneContent,
  shouldMountBrowserTabGuest,
  type BrowserSidePaneTab,
  type BrowserUseSidePaneTab,
  type BrowserSidePaneMetadata,
  type OpenScopedSubagentSideTabRequest,
  type OpenScopedWorkflowActorSessionSideTabRequest,
  type OpenScopedWorkflowWorkspaceSideTabRequest,
  type OpenScopedWorkflowArtifactSideTabRequest,
  type OpenScopedWorkflowRunSideTabRequest,
  type OpenBackgroundBashSideTabRequest,
  type OpenBackgroundTasksSideTabRequest,
  type OpenAgentOfficeSideTabRequest,
  type WorkspaceSidePaneState,
  type WorkspaceSidePaneTab,
} from "@/lib/workspaceSidePane.js";
import { inferMediaPreview, isPdfPreviewPath, type CodeViewerSource } from "@/lib/codeViewer.js";
import { buildDiffLineTabSource } from "@/lib/diffLineTabSource.js";
import { normalizeDiffPath } from "@/lib/diffAnnotations.js";
import { isAbsoluteFilePath, joinFilePath } from "@/lib/path.js";
import type { ReviewAnchorJumpTarget } from "@/lib/reviewComments.js";
import { requestReviewDiffJump } from "@/lib/reviewDiffJump.js";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import { getVisibleSidePaneTabs, isExperimentalWorkspaceTab } from "@/lib/workspaceSidePane.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { ArtifactSidePane } from "@/artifacts/ArtifactSidePane.js";
import { toast } from "@/components/ui/toast.js";
import { useTerminalAgentStatus } from "@/terminal/useTerminalAgentStatus.js";
import {
  ActivityIcon,
  Building2Icon,
  InfoIcon,
  MessagesSquareIcon,
  PaletteIcon,
  BugIcon,
  BugPlayIcon,
  EyeOffIcon,
  FileTextIcon,
  NotebookPenIcon,
  SearchIcon,
  FileDiffIcon,
  GlobeIcon,
  MessageSquareTextIcon,
  PlusIcon,
  SmartphoneIcon,
  SquareTerminalIcon,
  Columns2Icon,
  EllipsisIcon,
  Rows2Icon,
  FolderOpenIcon,
  LayoutTemplateIcon,
  PanelTopIcon,
  PanelsTopLeftIcon,
  type LucideIcon,
} from "lucide-react";
import { useOpenDesignCanvas } from "@/design-canvas/useOpenDesignCanvas.js";

const WorkChatView = lazy(() =>
  import("@/work-chat/WorkChatView.js").then((module) => ({ default: module.WorkChatView })),
);

const SIDE_PANE_CONTENT_WIDTH_LOCK_DURATION_MS = 200;
const PREVIEW_PANE_RESIZE_SETTLE_DELAY_MS = 220;
type TabsScrollMaskEdges = {
  left: boolean;
  right: boolean;
};
type OpenTabLauncherItem = {
  id: OpenTabLauncherItemId | "background-tasks" | "agent-office" | "session-info" | "whiteboard" | "find-in-files" | "specs" | "notes" | "design-canvas" | "work-chat";
  label: string;
  icon: LucideIcon;
  onOpen: () => void;
};
const EMPTY_SIDE_PANE_TABS: WorkspaceSidePaneState["tabs"] = [];
const EMPTY_TABS_SCROLL_MASK_EDGES: TabsScrollMaskEdges = {
  left: false,
  right: false,
};

function DetachedSidePanePlaceholder({
  title,
  label,
  dockLabel,
  onDock,
}: {
  title: string;
  label: string;
  dockLabel: string;
  onDock: () => void;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-2 bg-background p-4 text-center">
      <span className="text-ui-sm text-foreground-subtle">{label}</span>
      <span className="max-w-full truncate text-ui-base font-medium text-foreground">{title}</span>
      <Button type="button" variant="outline" size="sm" onClick={onDock}>
        {dockLabel}
      </Button>
    </div>
  );
}

function SuspendedBrowserSidePaneContent({
  tab,
  isShown,
  regionStyle,
}: {
  tab: BrowserSidePaneTab | BrowserUseSidePaneTab;
  isShown: boolean;
  regionStyle?: CSSProperties;
}) {
  const platform = usePlatform();
  const tabId = tab.type === "browser-use" ? tab.tabId : tab.id;
  const generation = tab.residencyGeneration ?? 0;

  useEffect(() => {
    if (tab.residency !== "suspended") return;
    // React effect in the old UnifiedBrowserView submitted an unmount callback; only after the callback ack is the main process safe.
    // Close the corresponding guest WebContents to avoid a render-process-gone during suspend being treated as a crash and immediately rebuilt.
    // info close-to-close: a suspended shell will first unload <webview> if it is removed at that moment.
    // CDP still attached opens a UAF window in the main process; this log will vary with the shell timing of UnifiedBrowserView.
    // Remove the match point, used to reference the destroyer when the guest is destroyed.
    logger.info("[browser-use] tab Replacing the shell, suspend ready ack", { generation, tabId });
    void platform.browserViewSuspendReady?.({ tabId, generation }).catch((error) => {
      logger.debug("[browser-use] suspend ready ack failed", {
        error: error instanceof Error ? error.message : String(error),
        generation,
        tabId,
      });
    });
  }, [generation, platform, tab.residency, tabId]);

  // A suspended agent tab can become the shown tab without a tab click (opening the pane selects
  // its latest agent tab), for example a tab recovered after a restart (specs/browser-use.md,
  // "Attention supervision (row 1531)"). Shown means the user is looking at it, so it is brought
  // back once per suspension generation; selection is never attention approval.
  const residentRequestRef = useRef<number | null>(null);
  const browserUseScope =
    tab.type === "browser-use" && tab.workspaceKey
      ? {
          tabId: tab.tabId,
          workspaceKey: tab.workspaceKey,
          ...(tab.remoteSessionId ? { remoteSessionId: tab.remoteSessionId } : {}),
          sessionId: tab.sessionId,
        }
      : null;
  const browserUseScopeKey = browserUseScope ? JSON.stringify(browserUseScope) : null;
  useEffect(() => {
    if (!isShown || tab.residency !== "suspended" || !browserUseScopeKey) return;
    if (residentRequestRef.current === generation) return;
    residentRequestRef.current = generation;
    void platform
      .browserViewEnsureResident?.(JSON.parse(browserUseScopeKey) as NonNullable<typeof browserUseScope>)
      .catch((error: unknown) => {
        logger.warn("[browser-use] shown suspended tab restore failed", {
          error: error instanceof Error ? error.message : String(error),
          tabId,
        });
      });
  }, [browserUseScopeKey, generation, isShown, platform, tab.residency, tabId]);

  return (
    <TabsContent
      value={tab.id}
      forceMount
      data-state={isShown ? "active" : "inactive"}
      data-browser-tab-residency="suspended"
      className="relative z-10 h-full min-h-0 bg-background data-[state=inactive]:hidden"
      style={regionStyle}
    />
  );
}

function readViewportInlineIntersectionSize(element: HTMLElement | null) {
  if (!element || typeof window === "undefined") {
    return null;
  }

  const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0;
  if (viewportWidth <= 0) {
    return null;
  }

  const rect = element.getBoundingClientRect();
  const visibleLeft = Math.max(0, rect.left);
  const visibleRight = Math.min(viewportWidth, rect.right);
  return Math.max(0, Math.round(visibleRight - visibleLeft));
}

function useViewportInlineIntersectionSize<TElement extends HTMLElement>(
  elementRef: RefObject<TElement | null>,
  enabled: boolean,
) {
  const [visibleInlineSizePx, setVisibleInlineSizePx] = useState<number | null>(null);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      setVisibleInlineSizePx(null);
      return;
    }

    const element = elementRef.current;
    if (!element) {
      setVisibleInlineSizePx(null);
      return;
    }

    let frameId: number | null = null;
    const update = () => {
      frameId = null;
      const next = readViewportInlineIntersectionSize(element);
      setVisibleInlineSizePx((current) => (current === next ? current : next));
    };
    const scheduleUpdate = () => {
      if (frameId !== null) {
        return;
      }

      if (typeof window.requestAnimationFrame !== "function") {
        update();
        return;
      }

      frameId = window.requestAnimationFrame(update);
    };

    update();
    window.addEventListener("resize", scheduleUpdate, { passive: true });
    window.addEventListener("scroll", scheduleUpdate, {
      capture: true,
      passive: true,
    });

    const resizeObserver =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleUpdate);
    resizeObserver?.observe(element);

    return () => {
      window.removeEventListener("resize", scheduleUpdate);
      window.removeEventListener("scroll", scheduleUpdate, { capture: true });
      resizeObserver?.disconnect();
      if (frameId !== null) {
        window.cancelAnimationFrame(frameId);
      }
    };
  }, [elementRef, enabled]);

  return visibleInlineSizePx;
}

function useWindowResizeSettling(enabled: boolean) {
  const [isResizeSettling, setIsResizeSettling] = useState(false);
  const resizeSettleTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      setIsResizeSettling(false);
      return;
    }

    const finishSettling = () => {
      resizeSettleTimerRef.current = null;
      setIsResizeSettling(false);
    };

    const markSettling = () => {
      // During window resize, the thousands of Shadow DOM nodes in a large-document PreviewPane participate every time.
      // React commit + Layout. Only resize here is considered a short period of instability; after the size stops jittering, the weight is restored.
      setIsResizeSettling((current) => (current ? current : true));
      if (resizeSettleTimerRef.current !== null) {
        window.clearTimeout(resizeSettleTimerRef.current);
      }
      resizeSettleTimerRef.current = window.setTimeout(
        finishSettling,
        PREVIEW_PANE_RESIZE_SETTLE_DELAY_MS,
      );
    };

    window.addEventListener("resize", markSettling, { passive: true });
    window.visualViewport?.addEventListener("resize", markSettling, {
      passive: true,
    });

    return () => {
      window.removeEventListener("resize", markSettling);
      window.visualViewport?.removeEventListener("resize", markSettling);
      if (resizeSettleTimerRef.current !== null) {
        window.clearTimeout(resizeSettleTimerRef.current);
        resizeSettleTimerRef.current = null;
      }
    };
  }, [enabled]);

  return isResizeSettling;
}

export function AnimatedSidePanePanel({
  dock = "right",
  areaControls,
  windowControlsInsetClass,
  services,
  isDesktop,
  isVisible,
  allowCollapse = false,
  fadeVisibility = true,
  sidePaneState,
  recentClosedSidePaneTabs,
  isBrowserOpen,
  supportsEmbeddedBrowser = true,
  workspaceAbsPath,
  workspaceIdentity,
  workspaceRemoteSessionId,
  activeTaskId,
  sidePaneOwnerId,
  gitState,
  activeGitSourceId,
  requestedReviewCommit,
  onReviewCommitConsumed,
  panelRef,
  panelElementRef,
  browserNavigationRequest,
  browserRestoreUrls,
  screenshotSurfaceRequest: screenshotSurfaceRequestProp = null,
  screenshotSurfaceTabId = null,
  fileChangeFindActiveIndex,
  fileChangeFindNavigationRequestId,
  fileChangeFindQuery,
  onFileChangeFindMatchCountChange,
  onCloseGit,
  onActivateTab,
  onReorderTab,
  onCloseTab,
  onCloseOtherTabs,
  onKeepTab,
  onCloseAllTabs,
  onReopenClosedTab,
  onOpenBrowserTab,
  onOpenTemporarySession,
  onEndTemporarySession,
  onOpenWhiteboard,
  onOpenDeveloperTools,
  onOpenRunDebug,
  onOpenFindInFiles,
  onOpenSpecs,
  onOpenNotes,
  onOpenTerminalTab,
  onTerminalInitialInputConsumed,
  onOpenReviewTab,
  onOpenSelectionSideConversation,
  selectionSideConversationDisabledReason,
  onRevealGitFileInTree,
  onOpenBrowserUrl,
  onOpenCodeViewer,
  onOpenFileLink,
  onOpenSubagentSession,
  onOpenWorkflowActorSession,
  onOpenWorkflowWorkspace,
  onOpenWorkflowArtifact,
  onOpenWorkflowRun,
  onOpenBackgroundBash,
  onOpenBackgroundTasks,
  onOpenAgentOffice,
  onOpenWorkChat,
  onOpenWorkChatTask,
  onExpandWorkChat,
  workspaceRemoteHostLabel,
  onOpenRooms,
  onOpenTerminalAt,
  onMoveTab,
  onCloseLowerRegion,
  onCloseRegion,
  onResizeRegionSplit,
  onSplitRegion,
  onFocusRegion,
  onOpenFiles,
  isFilesOpen,
  onTogglePreview,
  onOpenToolSettings,
  onSelectPlugin,
  toolsReadOnlyReason,
  onRefreshGit,
  onBrowserNavigationRequestHandled,
  onBrowserUrlChange,
  onBrowserPageMetadataChange,
  onSelectGitSource,
  frameClassName = "",
  captionControlsStyle,
  onCloseSidePane,
  hideCloseToggle = false,
  isCodeOnly = false,
  toggleSidePaneShortcutLabel,
  emptyState,
}: {
  /** Side of the conversation the pane is docked to (specs/side-pane-layout.md). */
  dock?: "right" | "left";
  areaControls?: React.ReactNode;
  /** Left padding of the upper tab bar when the pane is the leftmost bar of the window. */
  windowControlsInsetClass?: string;
  services: IServiceAccessor;
  frameClassName?: string;
  captionControlsStyle?: CSSProperties;
  onCloseSidePane?: () => void;
  /** Omit the duplicate side-pane toggle when the full-width WindowBar above owns it. */
  hideCloseToggle?: boolean;
  /** True when the workspace is in full-page Code mode (hides editor's Done-to-viewer button). */
  isCodeOnly?: boolean;
  toggleSidePaneShortcutLabel?: string;
  emptyState?: React.ReactNode;
  isDesktop?: boolean;
  isVisible: boolean;
  /** Keep the underlying resizable panel collapsible while the resize handle is hidden (e.g. Code focus) so instant layout-phase collapse succeeds on the first commit. */
  allowCollapse?: boolean;
  /**
   * Fade the pane in and out (the side pane next to Chat). False while the pane is the Code view's
   * main surface: a 200 ms fade there shows the window's translucent background through the whole
   * work area on Chat -> Code, which reads as a flash in the light theme (row 1609).
   */
  fadeVisibility?: boolean;
  sidePaneState: WorkspaceSidePaneState | null;
  recentClosedSidePaneTabs: RecentClosedSidePaneTab[];
  isBrowserOpen: boolean;
  supportsEmbeddedBrowser?: boolean;
  workspaceAbsPath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  activeTaskId: string | null;
  sidePaneOwnerId: string | null;
  gitState: ReturnType<typeof import("@/hooks/useGitRepository.js").useGitRepository>;
  activeGitSourceId: GitChangeSourceId;
  requestedReviewCommit: { workspaceKey: string; repositoryPath: string; remoteSessionId?: string; commit: string; requestId: number } | null;
  onReviewCommitConsumed: (requestId: number) => void;
  panelRef: RefObject<PanelImperativeHandle | null>;
  panelElementRef: RefObject<HTMLDivElement | null>;
  browserNavigationRequest: BrowserNavigationRequest | null;
  browserRestoreUrls: Record<string, string>;
  screenshotSurfaceRequest?: BrowserViewScreenshotSurfacePreparePayload | null;
  screenshotSurfaceTabId?: string | null;
  fileChangeFindActiveIndex: number;
  fileChangeFindNavigationRequestId: number;
  fileChangeFindQuery: string;
  onFileChangeFindMatchCountChange: (count: number) => void;
  onCloseCodeViewer: () => void;
  onCloseGit: () => void;
  onActivateTab: (tabId: string) => void;
  onReorderTab: (activeTabId: string, overTabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onCloseOtherTabs: (tabId: string) => void;
  onKeepTab?: (tabId: string) => void;
  onCloseAllTabs: () => void;
  onReopenClosedTab: (tabId: string) => void;
  onOpenBrowserTab: () => void;
  /** Opens an explicitly temporary signed-out browser session (specs/browser-use.md). */
  onOpenTemporarySession: () => Promise<void> | void;
  /** Ends a temporary signed-out session; Main discards its storage now. */
  onEndTemporarySession: (partition: string) => Promise<void> | void;
  onOpenWhiteboard: () => void;
  onOpenDeveloperTools: () => void;
  /** Opens the Run and Debug pane (specs/debug-workbench.md). */
  onOpenRunDebug?: () => void;
  onOpenFindInFiles?: () => void;
  /** Opens the read-only Specs tree (specs/spec-graph.md). */
  onOpenSpecs?: () => void;
  /** Opens the Notes pane (specs/notes-pages.md). */
  onOpenNotes?: () => void;
  onOpenTerminalTab: () => void;
  /** Clears a terminal tab's one-time prefill after its PTY accepted the command. */
  onTerminalInitialInputConsumed?: (tabId: string) => void;
  onOpenReviewTab: () => void;
  onOpenSelectionSideConversation: () => void;
  selectionSideConversationDisabledReason?: string;
  onRevealGitFileInTree?: (path: string) => void;
  onOpenBrowserUrl: (url: string) => void;
  onOpenCodeViewer: (source: CodeViewerSource, options?: { preview?: boolean }) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
  onOpenBackgroundBash?: (request: OpenBackgroundBashSideTabRequest) => void;
  /** specs/background-tasks.md */
  onOpenBackgroundTasks?: (request: OpenBackgroundTasksSideTabRequest) => void;
  /** specs/agent-office.md */
  onOpenAgentOffice?: (request: OpenAgentOfficeSideTabRequest) => void;
  /** specs/bot-rooms.md slice 1g: open the Work chat tab. */
  onOpenWorkChat?: () => void;
  /** Open a bot's session task from the Work chat roster. */
  onOpenWorkChatTask?: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
  /** Expand Work chat to the full-page view. */
  onExpandWorkChat?: () => void;
  /** specs/session-info-panel.md: header label of the workspace's remote target, when remote. */
  workspaceRemoteHostLabel?: string;
  /** specs/agent-office.md / specs/model-rooms.md: open Rooms (create sheet or a room). */
  onOpenRooms?: (request: AgentOfficeRoomsRequest) => void;
  onOpenTerminalAt?: (
    cwd: string,
    options?: {
      handoffId?: string;
      title?: string;
      region?: "upper" | "lower";
      initialInput?: string;
    },
  ) => void;
  /** specs/side-pane-layout.md: Move to top / bottom and drag between the strips. */
  onMoveTab?: (tabId: string, region: SidePaneRegion, beforeTabId?: string | null) => void;
  onCloseLowerRegion?: () => void;
  onSplitRegion?: (direction: "horizontal" | "vertical", anchor?: SidePaneRegion) => void;
  onCloseRegion?: (region: SidePaneRegion) => void;
  onResizeRegionSplit?: (id: string, firstRatio: number) => void;
  onFocusRegion?: (region: SidePaneRegion) => void;
  onOpenFiles?: () => void;
  /** Whether the sidebar file tree is showing; marks the Files tools card active. */
  isFilesOpen?: boolean;
  /** The existing browser Preview toggle, offered as a direct Tools card. */
  onTogglePreview?: () => void;
  onOpenToolSettings?: (target: WorkbenchToolSettingsTarget) => void;
  onSelectPlugin?: (mention: ComposerMentionPrefill) => void;
  toolsReadOnlyReason?: string;
  onOpenSubagentSession: (request: OpenScopedSubagentSideTabRequest) => void;
  /** Click Details on the node page → Opens that node's example transcript tab. */
  onOpenWorkflowActorSession?: (request: OpenScopedWorkflowActorSessionSideTabRequest) => void;
  /** Click Screenshots on the detail page → Opens the script transcript tab and scrolls to that position. */
  onOpenWorkflowWorkspace?: (request: OpenScopedWorkflowWorkspaceSideTabRequest) => void;
  /** Click a product card on the detail page → Opens the full-size product tab. */
  onOpenWorkflowArtifact?: (request: OpenScopedWorkflowArtifactSideTabRequest) => void;
  /** Click a row on the directory page → Opens that run's details page tab (the directory → details flow is the reason this page exists). */
  onOpenWorkflowRun?: (request: OpenScopedWorkflowRunSideTabRequest) => void;
  onRefreshGit: () => void;
  onBrowserNavigationRequestHandled: (requestId: string) => void;
  onBrowserUrlChange: (tabId: string, url: string) => void;
  onBrowserPageMetadataChange: (tabId: string, metadata: BrowserSidePaneMetadata) => void;
  onSelectGitSource: (value: GitChangeSourceId) => void;
}) {
  const { intl } = useOrvletIntl();
  const sidePanePopouts = useSidePanePopouts(Boolean(isDesktop));
  const isOfficeMode = useIsOfficeMode();
  const developerToolsEnabled = useDeveloperToolsVisibility();
  const isDragCollapsible = !isVisible || allowCollapse;
  const isResizeDisabled = !isVisible;
  const workspaceKey = workspaceIdentity?.trim() || workspaceAbsPath;
  const [toolsLandingScope, setToolsLandingScope] = useState<string | null>(null);
  const focusToolsAfterMenuRef = useRef(false);
  const currentToolsScope = `${workspaceKey}\u0000${workspaceRemoteSessionId ?? ""}\u0000${sidePaneOwnerId ?? ""}\u0000${activeTaskId ?? ""}`;
  const isToolsLandingOpen = toolsLandingScope === currentToolsScope && !screenshotSurfaceRequestProp;
  // Session overview (specs/side-panel-overview.md): read the task's recorded outputs once per
  // landing open; no polling. Failure leaves the section without outputs.
  const [landingOutputs, setLandingOutputs] = useState<{ taskId: string; outputs: TaskOutput[] } | null>(null);
  // The landing is shown either from the Tools entry (isToolsLandingOpen) or as the empty side pane
  // with no tabs; both read the session overview when they become visible.
  const landingShown = isToolsLandingOpen || (isVisible && (sidePaneState?.tabs.length ?? 0) === 0);
  useEffect(() => {
    const outputService = services.taskOutputService;
    if (!landingShown || !activeTaskId || !outputService) return;
    let current = true;
    void Promise.resolve()
      .then(() => outputService.listTaskOutputs({ workspaceKey, taskId: activeTaskId }))
      .then(
        (record) => { if (current) setLandingOutputs({ taskId: activeTaskId, outputs: record?.outputs ?? [] }); },
        () => { if (current) setLandingOutputs({ taskId: activeTaskId, outputs: [] }); },
      );
    return () => { current = false; };
  }, [activeTaskId, isToolsLandingOpen, isVisible, landingShown, services, sidePaneState?.tabs.length, workspaceKey]);
  const closeToolsLanding = useCallback(() => {
    setToolsLandingScope(null);
    if (sidePaneState?.activeTabId) focusSidePaneTabSoon(sidePaneState.activeTabId);
  }, [sidePaneState?.activeTabId]);
  const activatePaneTab = useCallback((tabId: string) => {
    setToolsLandingScope(null);
    onActivateTab(tabId);
  }, [onActivateTab]);
  useEffect(() => { setToolsLandingScope(null); }, [currentToolsScope, sidePaneState?.activeTabId]);
  const experimentalTools = useExperimentalWorkspaceTools();
  const savedTabs = sidePaneState?.tabs ?? EMPTY_SIDE_PANE_TABS;
  const tabs = useMemo(() => experimentalTools ? savedTabs : savedTabs.filter(tab =>
    !isExperimentalWorkspaceTab(tab.type)),
    [experimentalTools, savedTabs]);
  const closePaneTab = useCallback(
    (tabId: string) => {
      sidePanePopouts.closeForTab(tabId);
      onCloseTab(tabId);
    },
    [onCloseTab, sidePanePopouts.closeForTab],
  );
  const closeOtherPaneTabs = useCallback(
    (tabId: string) => {
      for (const detachedTabId of sidePanePopouts.entries.keys()) {
        if (detachedTabId !== tabId) sidePanePopouts.closeForTab(detachedTabId);
      }
      onCloseOtherTabs(tabId);
    },
    [onCloseOtherTabs, sidePanePopouts.closeForTab, sidePanePopouts.entries],
  );
  const closeAllPaneTabs = useCallback(() => {
    for (const detachedTabId of sidePanePopouts.entries.keys()) {
      sidePanePopouts.closeForTab(detachedTabId);
    }
    onCloseAllTabs();
  }, [onCloseAllTabs, sidePanePopouts.closeForTab, sidePanePopouts.entries]);
  const popOutPaneTab = useCallback(
    (tabId: string) => {
      const tab = tabs.find((candidate) => candidate.id === tabId);
      if (!tab || !isDesktop || !isSidePaneTabPopoutSupported(tab.type)) return;
      const opened = sidePanePopouts.open(tabId, getSidePaneTabTitle(tab, intl.formatMessage), tab.type);
      if (!opened) {
        toast(intl.formatMessage({ id: "sidePane.popOutFailed" }), { variant: "warning" });
      }
    },
    [intl, isDesktop, sidePanePopouts.open, tabs],
  );
  useEffect(() => {
    sidePanePopouts.retainTabIds(new Set(tabs.map((tab) => tab.id)));
  }, [sidePanePopouts.retainTabIds, tabs]);
  useEffect(() => {
    for (const tab of tabs) {
      sidePanePopouts.updateTitle(tab.id, getSidePaneTabTitle(tab, intl.formatMessage));
    }
  }, [intl.formatMessage, sidePanePopouts.updateTitle, tabs]);
  const screenshotSurfaceRequest = screenshotSurfaceRequestProp;
  const isScreenshotSurfaceActive = Boolean(screenshotSurfaceRequest);
  const screenshotSurfaceTab = screenshotSurfaceTabId
    ? tabs.find((tab) => tab.id === screenshotSurfaceTabId)
    : screenshotSurfaceRequest
      ? findScreenshotSurfaceTabForRender(tabs, screenshotSurfaceRequest)
      : undefined;
  const visibleTabs = useMemo(
    () => getVisibleSidePaneTabs(tabs, { workspaceKey, ownerTaskId: sidePaneOwnerId }),
    [sidePaneOwnerId, tabs, workspaceKey],
  );
  const auxThreadTabs = useMemo<AuxThreadTabSummary[]>(() => {
    const out: AuxThreadTabSummary[] = [];
    for (const candidate of visibleTabs) {
      if (candidate.type === "selection-side-chat") {
        out.push({
          id: candidate.id,
          kind: "side-chat",
          title: `Side chat ${candidate.ordinal}`,
          sessionId: candidate.childSessionId,
        });
      } else if (candidate.type === "subagent-session") {
        out.push({
          id: candidate.id,
          kind: "subagent",
          title: candidate.title || "Subagent",
          sessionId: candidate.childSessionId,
        });
      } else if (candidate.type === "workflow-run") {
        out.push({
          id: candidate.id,
          kind: "linked-task",
          title: candidate.workflowName || "Workflow run",
          sessionId: candidate.runId,
        });
      } else if (candidate.type === "workflow-actor-session") {
        out.push({
          id: candidate.id,
          kind: "linked-task",
          title: candidate.siteId ? `${candidate.siteId} #${candidate.ordinal}` : "Linked task",
          sessionId: candidate.actorSessionId ?? candidate.runId,
        });
      }
    }
    return out;
  }, [visibleTabs]);
  const handleReturnToParentThread = useCallback(
    (parentSessionId: string) => {
      onOpenWorkChatTask?.(workspaceAbsPath, parentSessionId, workspaceIdentity);
    },
    [onOpenWorkChatTask, workspaceAbsPath, workspaceIdentity],
  );
  // All groups project the same tab owner; geometry never reparents mounted tab content.
  const storedLowerRatio = useSidePaneRegionLayoutStore((state) => state.lowerRatio);
  const splitDirection = useSidePaneRegionLayoutStore((state) => state.direction);
  const setStoredLowerRatio = useSidePaneRegionLayoutStore((state) => state.setLowerRatio);
  const regionView = useMemo(
    () =>
      resolveSidePaneRegionView(
        sidePaneState,
        visibleTabs,
        {
          workspaceKey,
          ownerTaskId: sidePaneOwnerId,
        },
        { direction: splitDirection, lowerRatio: storedLowerRatio },
      ),
    [sidePaneState, visibleTabs, workspaceKey, sidePaneOwnerId, splitDirection, storedLowerRatio],
  );
  const groups = regionView.groups;
  const primaryGroup = groups[0];
  const upperTabs = primaryGroup?.tabs ?? EMPTY_SIDE_PANE_TABS;
  const isSplit = regionView.isSplit;
  const visibleActiveTabId = primaryGroup?.activeTabId ?? "";
  const explicitSplit = hasExplicitSidePaneSplit(sidePaneState, {
    workspaceKey,
    ownerTaskId: sidePaneOwnerId,
  });
  const focusedRegion = explicitSplit ? sidePaneState?.regionSplit?.target : primaryGroup?.region;
  // Ctrl+F6 / Ctrl+Shift+F6 move focus between groups in visual order and Alt+Shift+Arrow reorders the
  // focused tab (specs/side-pane-layout.md, "Keyboard arrangement"). They are window shortcut commands, so
  // Settings > Keyboard Shortcuts can rebind them. The handlers are read when a key is pressed: a command
  // that cannot act right now is null, and the key then falls through untouched (Alt+Shift+Arrow still
  // selects words in text fields).
  const cycleGroup = (delta: 1 | -1) => {
    const next = cycleGroupRegion(
      groups.map((group) => group.region),
      focusedRegion,
      delta,
    );
    if (!next) return;
    onFocusRegion?.(next);
    const nextGroup = groups.find((group) => group.region === next);
    const activeTab = nextGroup
      ? document.getElementById(sidePaneTabDomIds(nextGroup.activeTabId).tab)
      : null;
    activeTab?.focus({ preventScroll: true });
  };
  const focusedSidePaneTab = () => {
    const focused = document.activeElement;
    if (!focused || focused.getAttribute("role") !== "tab") return null;
    return visibleTabs.find((tab) => sidePaneTabDomIds(tab.id).tab === focused.id) ?? null;
  };
  const reorderFocusedTab = (delta: 1 | -1) => {
    const tab = focusedSidePaneTab();
    if (!tab) return;
    const inGroup = groups.find((group) => group.tabs.some((candidate) => candidate.id === tab.id))?.tabs ?? [];
    const target = reorderTarget(
      inGroup.map((candidate) => candidate.id),
      tab.id,
      delta,
    );
    if ("reason" in target) {
      announce(target.reason);
      return;
    }
    onReorderTab(tab.id, target.overId);
    // The reordered tab keeps keyboard focus.
    const tabElementId = sidePaneTabDomIds(tab.id).tab;
    requestAnimationFrame(() => document.getElementById(tabElementId)?.focus({ preventScroll: true }));
  };
  const keyboardOwnedByOverlay = () => Boolean(document.querySelector('[role="dialog"], [role="menu"]'));
  useAppKeyboard({
    get cycleSidePaneGroupForward() {
      return isVisible && groups.length > 1 && !keyboardOwnedByOverlay() ? () => cycleGroup(1) : null;
    },
    get cycleSidePaneGroupBackward() {
      return isVisible && groups.length > 1 && !keyboardOwnedByOverlay() ? () => cycleGroup(-1) : null;
    },
    get moveSidePaneTabLeft() {
      return isVisible && focusedSidePaneTab() ? () => reorderFocusedTab(-1) : null;
    },
    get moveSidePaneTabRight() {
      return isVisible && focusedSidePaneTab() ? () => reorderFocusedTab(1) : null;
    },
  });
  const [ratioPreview, setRatioPreview] = useState<{ id: string; ratio: number } | null>(null);
  const regionContainerRef = useRef<HTMLDivElement | null>(null);
  // The px size of the area the groups fill: the effective ratios keep every group at its minimum width (the stored ratios are untouched).
  const [groupAreaSize, setGroupAreaSize] = useState<{ width: number; height: number } | null>(null);
  const observedGroupAreaRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const element = regionContainerRef.current;
    if (!element || typeof ResizeObserver === "undefined" || observedGroupAreaRef.current === element) return;
    observedGroupAreaRef.current = element;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      setGroupAreaSize((current) =>
        current && Math.round(current.width) === Math.round(width) && Math.round(current.height) === Math.round(height)
          ? current
          : { width, height },
      );
    };
    measure();
    // One observer per container element; it ends with the element (the pane keeps the same container while mounted).
    new ResizeObserver(measure).observe(element);
  });
  const geometry = useMemo(
    () => resolveSidePaneGroupGeometry(regionView.root, ratioPreview, groupAreaSize),
    [regionView.root, ratioPreview, groupAreaSize],
  );
  const shownTabIds = useMemo(() => new Set(groups.map((group) => group.activeTabId)), [groups]);
  const isTabShown = (tabId: string) => !isToolsLandingOpen && shownTabIds.has(tabId);
  const visibleTerminalSessionIds = useMemo(
    () =>
      visibleTabs
        .filter((tab) => tab.type === "terminal" && shownTabIds.has(tab.id))
        .map((tab) => tab.id),
    [shownTabIds, visibleTabs],
  );
  const agentStatusBySession = useTerminalAgentStatus(
    services,
    visibleTerminalSessionIds,
    isVisible && visibleTabs.some((tab) => tab.type === "terminal"),
  );
  const regionOfTab = (tabId: string): SidePaneRegion =>
    groups.find((group) => group.tabs.some((tab) => tab.id === tabId))?.region ??
    primaryGroup?.region ??
    "upper";
  const regionStyleFor = (tab: WorkspaceSidePaneTab): CSSProperties | undefined => {
    const rect = geometry.groups.get(regionOfTab(tab.id));
    return isSplit && rect ? sidePaneGroupContentStyle(rect) : undefined;
  };
  const rootSessionId = sidePaneOwnerId ?? activeTaskId;
  const sidePanePlatform = useOptionalPlatform();
  const openBackgroundTasks =
    onOpenBackgroundTasks && rootSessionId
      ? () =>
          onOpenBackgroundTasks({
            workspacePath: workspaceAbsPath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
            rootSessionId,
          })
      : undefined;
  const openAgentOffice =
    experimentalTools && onOpenAgentOffice && rootSessionId
      ? () =>
          onOpenAgentOffice({
            workspacePath: workspaceAbsPath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
            rootSessionId,
          })
      : undefined;
  // Session info (specs/session-info-panel.md): one per task.
  const openSessionInfo = rootSessionId
    ? () =>
        requestOpenSessionInfo({
          workspacePath: workspaceAbsPath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
          rootSessionId,
        })
    : undefined;
  // Device screen (specs/device-tools.md): desktop only, local workspaces only.
  const openDeviceScreen =
    sidePanePlatform?.captureMobileDeviceScreen && rootSessionId && !workspaceRemoteSessionId
      ? () =>
          requestOpenDeviceScreen({
            workspacePath: workspaceAbsPath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            rootSessionId,
          })
      : undefined;
  // Design canvas (specs/design-canvas.md): the task's tab, only for this pane's exact workspace.
  const openDesignCanvas = useOpenDesignCanvas({
    taskId: activeTaskId,
    workspacePath: workspaceAbsPath,
    workspaceIdentity,
    remoteSessionId: workspaceRemoteSessionId,
  });
  const handleMoveTab = (tabId: string, region: SidePaneRegion, beforeTabId?: string | null) => {
    if (!onMoveTab) return;
    onMoveTab(tabId, region, beforeTabId);
    focusSidePaneTabSoon(tabId);
  };
  const [isAddMenuOpen, setIsAddMenuOpen] = useState(false);
  const tabsScrollViewportRef = useRef<HTMLDivElement | null>(null);
  const tabsScrollContentRef = useRef<HTMLDivElement | null>(null);
  const [lockedContentWidthPx, setLockedContentWidthPx] = useState<number | null>(null);
  const shouldMountContent = shouldMountSidePaneContent(isVisible, tabs);
  const [hasRenderedSidePane, setHasRenderedSidePane] = useState(shouldMountContent);
  // Latch during render, not in a passive effect (row 1609): the first open
  // — Chat -> Code opens this pane — must paint its tabs in the first frame.
  // An effect latch commits one empty bg-background frame, then pops the
  // content in. Same-commit adjustment as useAnimatedResizablePanel.
  if (shouldMountContent && !hasRenderedSidePane) {
    setHasRenderedSidePane(true);
  }
  const heavyRenderedTabIdsRef = useRef<Set<string>>(new Set());
  const [_isTabsOverflowing, setIsTabsOverflowing] = useState(false);
  const [tabsScrollMaskEdges, setTabsScrollMaskEdges] = useState<TabsScrollMaskEdges>({
    left: false,
    right: false,
  });
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const sidePaneVisibleInlineSizePx = useViewportInlineIntersectionSize(
    panelElementRef,
    hasRenderedSidePane,
  );
  const isWindowResizeSettling = useWindowResizeSettling(hasRenderedSidePane);
  const widthUnlockTimerRef = useRef<number | null>(null);
  const lastClosedContentWidthPxRef = useRef<number | null>(null);
  const previousIsVisibleRef = useRef(isVisible);
  const panelLayout = resolveAnimatedSidePanePanelLayout();
  const hasReviewTab = visibleTabs.some((tab) => tab.type === "git");
  const canOpenSelectionSideConversation = !selectionSideConversationDisabledReason && shouldOfferSelectionSideConversation({
    activeTaskId,
  });
  const tabDragSensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 4,
      },
    }),
  );

  const handleTabDragStart = (event: DragStartEvent) => {
    setDraggingTabId(String(event.active.id));
  };

  const handleTabDragEnd = (event: DragEndEvent) => {
    setDraggingTabId(null);
    const { active, over } = event;
    if (!over || active.id === over.id) {
      return;
    }

    const activeId = String(active.id);
    const overId = String(over.id);
    const activeRegion = regionOfTab(activeId);
    const dropRegion = parseSidePaneRegionDropId(overId);
    if (dropRegion) {
      // Dropped on a strip (or the "show below" zone): move to the end of that region.
      if (dropRegion !== activeRegion) handleMoveTab(activeId, dropRegion);
      return;
    }
    const overRegion = regionOfTab(overId);
    if (overRegion !== activeRegion) {
      handleMoveTab(activeId, overRegion, overId);
      return;
    }
    onReorderTab(activeId, overId);
  };

  const handleTabDragCancel = () => {
    setDraggingTabId(null);
  };

  const readInitialExpandedContentWidthPx = () => {
    const panelElement = panelElementRef.current;
    const panelGroupElement = panelElement?.parentElement;
    const panelGroupWidthPx = Math.round(panelGroupElement?.getBoundingClientRect().width ?? 0);

    if (!Number.isFinite(panelGroupWidthPx) || panelGroupWidthPx <= 0) {
      return null;
    }

    return resolveSidePaneDefaultExpandedWidthPx(panelGroupWidthPx);
  };

  // The first-open latch above keeps the Tabs/Git/Browser block mounted after
  // the first opening; subsequent closes only hide it, so the close animation
  // and internal state survive.

  // Layout phase (row 1609): the lock decision must reach the first painted frame of the
  // transition. As a passive effect the first frame painted unlocked and the next frames at
  // the lock width.
  useLayoutEffect(() => {
    const previousIsVisible = previousIsVisibleRef.current;
    previousIsVisibleRef.current = isVisible;

    if (widthUnlockTimerRef.current !== null) {
      window.clearTimeout(widthUnlockTimerRef.current);
      widthUnlockTimerRef.current = null;
    }

    if (previousIsVisible && !isVisible) {
      const currentPanelWidthPx = Math.round(
        panelElementRef.current?.getBoundingClientRect().width ?? 0,
      );
      // side pane The content layer will follow the external layer panel Together participating in the transition
      // Here, lock the current piksel width before picking up, to avoid the inside Tabs/Git/Browser Repeat first and then dissolve.
      const closingWidthPx = currentPanelWidthPx > 0 ? currentPanelWidthPx : null;
      lastClosedContentWidthPxRef.current = closingWidthPx ?? lastClosedContentWidthPxRef.current;
      setLockedContentWidthPx(closingWidthPx);
      // Once the panel has collapsed, release the lock: a collapsed pane keeps no laid-out content
      // beside the conversation (it is also hidden below), so nothing of it can be hit or overlap.
      widthUnlockTimerRef.current = window.setTimeout(() => {
        setLockedContentWidthPx(null);
        widthUnlockTimerRef.current = null;
      }, SIDE_PANE_CONTENT_WIDTH_LOCK_DURATION_MS);
      return;
    }

    if (!previousIsVisible && isVisible) {
      // On first launch there is no "last collapsed width" to reuse, so the content is first laid out at width 0 and the width used for layout is backfilled.
      // Use here PanelGroup The real piksel width exchanges the default extension width, first giving the content layer a closing width near the final mode;
      // Wait 200ms After the transition ends, the fixed width is removed again and restored to the normal adaptation layout.
      // The lock only serves a panel that is about to slide wider (row 1609, see
      // resolveOpeningContentLockWidthPx).
      const openingPanelWidthPx = Math.round(panelElementRef.current?.getBoundingClientRect().width ?? 0);
      setLockedContentWidthPx((currentWidthPx) =>
        resolveOpeningContentLockWidthPx({
          openingPanelWidthPx,
          lockWidthPx:
            currentWidthPx ?? lastClosedContentWidthPxRef.current ?? readInitialExpandedContentWidthPx(),
        }),
      );
      widthUnlockTimerRef.current = window.setTimeout(() => {
        setLockedContentWidthPx(null);
        widthUnlockTimerRef.current = null;
      }, SIDE_PANE_CONTENT_WIDTH_LOCK_DURATION_MS);
    }
  }, [isVisible, panelElementRef]);

  useEffect(() => {
    return () => {
      if (widthUnlockTimerRef.current !== null) {
        window.clearTimeout(widthUnlockTimerRef.current);
      }
    };
  }, []);

  const lockedContentStyle: CSSProperties | undefined =
    lockedContentWidthPx !== null
      ? {
          width: `${lockedContentWidthPx}px`,
        }
      : undefined;

  useEffect(() => {
    const viewport = tabsScrollViewportRef.current;
    const content = tabsScrollContentRef.current;

    if (!viewport || !content) {
      setIsTabsOverflowing(false);
      // When tabs are empty or refs are not yet mounted, reset scroll mask state
      // without creating unnecessary new object references that could trigger infinite update loops.
      setTabsScrollMaskEdges((current) =>
        current.left || current.right ? EMPTY_TABS_SCROLL_MASK_EDGES : current,
      );
      return;
    }

    const updateOverflowState = () => {
      const maxScrollLeft = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
      const addButton = viewport.parentElement?.querySelector<HTMLElement>(
        "[data-side-pane-add-tab-trigger]",
      );
      const addButtonWidth = addButton?.getBoundingClientRect().width ?? 0;
      // Directly inspecting content.scrollWidth causes ResizeObserver feedback loops because the add button
      // moves between inner and outer containers. resolveSidePaneTabsOverflow provides a stable overflow calculation.
      const isOverflowing = resolveSidePaneTabsOverflow({
        addButtonInside: Boolean(addButton && content.contains(addButton)),
        addButtonWidth,
        tabCount: upperTabs.length,
        viewportWidth: viewport.clientWidth,
      });
      setIsTabsOverflowing(isOverflowing);
      // Connect masks directly to real horizontal scroll overflow so edges never clip abruptly
      // when actual tab widths exceed the viewport even if the fixed-width heuristic reports false.
      setTabsScrollMaskEdges((current) => {
        const hasRealOverflow = maxScrollLeft > 1;
        const next = {
          left: hasRealOverflow && viewport.scrollLeft > 1,
          right: hasRealOverflow && viewport.scrollLeft < maxScrollLeft - 1,
        };

        if (current.left === next.left && current.right === next.right) {
          return current;
        }

        return next;
      });
    };

    // RAF-based debounce to coalesce resize events
    let rafId: number | null = null;
    let latestCallback = updateOverflowState;
    const debouncedUpdate = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        latestCallback();
      });
    };

    updateOverflowState();
    viewport.addEventListener("scroll", updateOverflowState, {
      passive: true,
    });

    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", debouncedUpdate);
      return () => {
        viewport.removeEventListener("scroll", updateOverflowState);
        window.removeEventListener("resize", debouncedUpdate);
        if (rafId !== null) cancelAnimationFrame(rafId);
      };
    }

    const resizeObserver = new ResizeObserver(() => {
      latestCallback = updateOverflowState;
      debouncedUpdate();
    });
    resizeObserver.observe(viewport);
    resizeObserver.observe(content);
    window.addEventListener("resize", debouncedUpdate);

    return () => {
      resizeObserver.disconnect();
      viewport.removeEventListener("scroll", updateOverflowState);
      window.removeEventListener("resize", debouncedUpdate);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [upperTabs]);

  useEffect(() => {
    const viewport = tabsScrollViewportRef.current;
    const content = tabsScrollContentRef.current;

    if (!visibleActiveTabId || !viewport || !content) {
      return;
    }

    let frameId: number | null = requestAnimationFrame(() => {
      frameId = null;
      const activeTab = Array.from(
        content.querySelectorAll<HTMLElement>("[data-side-pane-tab-id]"),
      ).find((element) => element.dataset.sidePaneTabId === visibleActiveTabId);

      if (!activeTab) {
        return;
      }

      const viewportRect = viewport.getBoundingClientRect();
      const activeTabRect = activeTab.getBoundingClientRect();
      const leftOverflow = activeTabRect.left - viewportRect.left;
      const rightOverflow = activeTabRect.right - viewportRect.right;

      if (leftOverflow < 0) {
        // When activating a tab from outside (such as opening a file or returning to a browser tab),
        // scroll the active tab element into view using actual bounding rects rather than estimates.
        viewport.scrollBy({ left: leftOverflow, behavior: "smooth" });
        return;
      }

      if (rightOverflow > 0) {
        viewport.scrollBy({ left: rightOverflow, behavior: "smooth" });
      }
    });

    return () => {
      if (frameId !== null) {
        cancelAnimationFrame(frameId);
      }
    };
  }, [visibleActiveTabId, visibleTabs]);

  const reviewFlagScope = useMemo(() => ({ taskId: activeTaskId }), [activeTaskId]);
  // While this pane is shown it is the target of the palette's side pane entries (lib/sidePaneCommandBridge.ts).
  const moreActionsRef = useRef<HTMLElement | null>(null);
  const overviewTriggerWrapRef = useRef<HTMLDivElement | null>(null);
  const pendingOverviewRef = useRef(false);
  const [overviewRequest, setOverviewRequest] = useState({ id: 0, anchored: false });
  // The overview's own button is hidden in a narrow pane (offsetParent is null); then it anchors to the More menu button.
  const requestTabOverview = () =>
    setOverviewRequest((current) => ({ id: current.id + 1, anchored: overviewTriggerWrapRef.current?.offsetParent === null }));
  const sidePaneCommandRef = useRef<(command: SidePaneCommand) => void>(() => undefined);
  useEffect(() => {
    sidePaneCommandRef.current = (command) => {
      if (command === "open-surface") {
        focusToolsAfterMenuRef.current = true;
        setToolsLandingScope(currentToolsScope);
      } else if (command === "tab-overview") {
        requestTabOverview();
      } else if (groups.length < 4) {
        onSplitRegion?.(command === "split-right" ? "horizontal" : "vertical");
      }
    };
  });
  useEffect(() => {
    if (!isVisible) return;
    return registerSidePaneCommandTarget((command) => sidePaneCommandRef.current(command));
  }, [isVisible]);
  const focusedLocalPreviewFile = useMemo(() => {
    if (!isVisible || workspaceRemoteSessionId) return null;
    const trimmedIdentity = workspaceIdentity?.trim();
    if (trimmedIdentity && trimmedIdentity !== workspaceAbsPath) return null;
    const activeId = sidePaneState?.activeTabId || visibleActiveTabId;
    const tab = visibleTabs.find((candidate) => candidate.id === activeId);
    if (!tab || tab.type !== "code-viewer") return null;
    const source = tab.source;
    if (source.workspaceRemoteSessionId) return null;
    const sourceIdentity = source.workspaceIdentity?.trim();
    if (sourceIdentity && sourceIdentity !== workspaceAbsPath) return null;
    const rawPath = source.path?.trim();
    return rawPath ? { workspaceKey, path: rawPath } : null;
  }, [
    isVisible,
    sidePaneState?.activeTabId,
    visibleActiveTabId,
    visibleTabs,
    workspaceAbsPath,
    workspaceIdentity,
    workspaceKey,
    workspaceRemoteSessionId,
  ]);
  useEffect(() => {
    if (!focusedLocalPreviewFile) return;
    return registerFocusedLocalFile(focusedLocalPreviewFile);
  }, [focusedLocalPreviewFile]);
  const renderTabTrigger = (
    tab: WorkspaceSidePaneTab,
    region: SidePaneRegion,
    regionTabs: readonly WorkspaceSidePaneTab[],
    regionActiveTabId: string,
  ) => {
    const title = getSidePaneTabTitle(tab, intl.formatMessage);
    const currentGroupIndex = groups.findIndex((group) => group.region === region);
    const moveTarget: SidePaneRegion = isSplit
      ? groups[(currentGroupIndex + 1) % groups.length]!.region
      : region === "upper"
        ? "lower"
        : "upper";
    return (
      <ReviewFlagContext.Provider key={tab.id} value={reviewFlagScope}>
      <SortableSidePaneTabTrigger
        key={tab.id}
        tab={tab}
        title={title}
        closeTabLabel={intl.formatMessage({ id: "sidePane.closeTab" }, { title })}
        closeTabMenuLabel={intl.formatMessage({ id: "sidePane.closeCurrentTab" })}
        closeOtherTabsLabel={intl.formatMessage({ id: "sidePane.closeOtherTabs" })}
        closeAllTabsLabel={intl.formatMessage({ id: "sidePane.closeAllTabs" })}
        diffBadgeLabel={intl.formatMessage({ id: "diff.title" })}
        isActive={tab.id === regionActiveTabId}
        agent={tab.type === "terminal" ? (agentStatusBySession.get(tab.id) ?? null) : null}
        onActivateTab={activatePaneTab}
        onCloseTab={closePaneTab}
        onCloseOtherTabs={closeOtherPaneTabs}
        onKeepTab={onKeepTab}
        {...(tab.type === "browser" || tab.type === "browser-use"
          ? {
              // Specs/browser-use.md, Desktop polish controls: Reload reloads this tab's guest; Duplicate opens a new
              // tab on the address the view last reported (else its initial address).
              onReloadBrowserTab: (tabId: string) =>
                window.dispatchEvent(new CustomEvent(BROWSER_TAB_RELOAD_EVENT, { detail: { tabId } })),
              onDuplicateBrowserTab: (tabId: string) => {
                const source = visibleTabs.find((candidate) => candidate.id === tabId);
                const initial = source?.type === "browser" ? source.initialUrl : null;
                const url = browserRestoreUrls[tabId] ?? initial;
                if (url) onOpenBrowserUrl(url);
                else onOpenBrowserTab();
              },
            }
          : {})}
        moveDisabledReason={
          arrangementUnavailableReason("move", { groupCount: groups.length, tabCount: regionTabs.length }) ??
          undefined
        }
        onCloseAllTabs={closeAllPaneTabs}
        canCloseOtherTabs={visibleTabs.length > 1}
        closeTabsToTheRightLabel={intl.formatMessage({ id: "sidePane.review.closeTabsToTheRight" })}
        onCloseTabsToTheRight={
          regionTabs.at(-1)?.id === tab.id
            ? undefined
            : (tabId) => {
                const index = regionTabs.findIndex((candidate) => candidate.id === tabId);
                for (const candidate of regionTabs.slice(index + 1)) {
                  closePaneTab(candidate.id);
                }
              }
        }
        {...(onMoveTab && isSplit
          ? {
              // One item per other group, so a tab reaches any group in a single move.
              moveTargets: groups
                .map((group, index) => ({
                  region: group.region,
                  label: paneMenuLabel(
                    `Move to group ${index + 1}`,
                    group.tabs.map((groupTab) => getSidePaneTabTitle(groupTab, intl.formatMessage)),
                  ),
                }))
                .filter((target) => target.region !== region),
              onMoveTo: (tabId: string, target: SidePaneRegion) => handleMoveTab(tabId, target),
            }
          : onMoveTab
            ? {
                moveLabel: paneMenuLabel(
                  "Move to another group",
                  (region === "upper" ? regionView.lowerTabs : regionView.upperTabs).map((otherTab) =>
                    getSidePaneTabTitle(otherTab, intl.formatMessage),
                  ),
                ),
                onMove: (tabId: string) => handleMoveTab(tabId, moveTarget),
                moveDisabled: !explicitSplit && region === "upper" && upperTabs.length <= 1,
              }
            : {})}
        {...(isDesktop && isSidePaneTabPopoutSupported(tab.type)
          ? {
              popOutLabel: intl.formatMessage({ id: "sidePane.popOut" }),
              onPopOut: popOutPaneTab,
            }
          : {})}
        />
      </ReviewFlagContext.Provider>
    );
  };

  const addTabMenu = (
    <DropdownMenu open={isAddMenuOpen} onOpenChange={setIsAddMenuOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-md"
          className="shrink-0 @[340px]/side-pane:w-auto @[340px]/side-pane:gap-1 @[340px]/side-pane:px-2"
          data-side-pane-add-trigger
          data-side-pane-add-tab-trigger=""
          aria-label={intl.formatMessage({
            id: "sidePane.addTab",
          })}
        >
          <PlusIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="hidden text-ui-sm font-medium @[340px]/side-pane:inline">Add tab</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48" onCloseAutoFocus={(event) => {
        if (focusToolsAfterMenuRef.current) {
          event.preventDefault();
          focusToolsAfterMenuRef.current = false;
          regionContainerRef.current?.querySelector<HTMLElement>("[data-testid=workbench-tools-landing] h2")?.focus({ preventScroll: true });
        }
      }}>
        <DropdownMenuItem data-side-pane-add-item="tools" onSelect={() => { focusToolsAfterMenuRef.current = true; setToolsLandingScope(currentToolsScope); }}>
          <PanelsTopLeftIcon className="size-4" />
          <span>New tab / Tools</span>
        </DropdownMenuItem>
        {canOpenSelectionSideConversation ? (
          <DropdownMenuItem
            data-side-pane-add-item="selection-side-conversation"
            onSelect={onOpenSelectionSideConversation}
          >
            <MessageSquareTextIcon className="size-4" />
            <span>{intl.formatMessage({ id: "sidePane.selectionChat" })}</span>
          </DropdownMenuItem>
        ) : null}
        {!isOfficeMode && !hasReviewTab ? (
          <DropdownMenuItem
            onSelect={() => {
              onOpenReviewTab();
            }}
          >
            <FileDiffIcon className="size-4" />
            <span>{intl.formatMessage({ id: "sidePane.review" })}</span>
          </DropdownMenuItem>
        ) : null}
        {/* Whiteboard (specs/whiteboard.md): a new board in a side-pane tab. */}
        {experimentalTools && (
          <DropdownMenuItem data-side-pane-add-item="whiteboard" onSelect={onOpenWhiteboard}>
            <PaletteIcon className="size-4" />
            <span>{intl.formatMessage({ id: "whiteboard.title" })}</span>
          </DropdownMenuItem>
        )}
        {openDesignCanvas ? (
          <DropdownMenuItem data-side-pane-add-item="design-canvas" onSelect={openDesignCanvas}>
            <LayoutTemplateIcon className="size-4" />
            <span>Design canvas</span>
          </DropdownMenuItem>
        ) : null}
        {!isOfficeMode ? (
          <DropdownMenuItem
            data-side-pane-add-item="terminal"
            onSelect={() => {
              onOpenTerminalTab();
            }}
          >
            <SquareTerminalIcon className="size-4" />
            <span>{intl.formatMessage({ id: "terminal.title" })}</span>
          </DropdownMenuItem>
        ) : null}
        {supportsEmbeddedBrowser ? (
          <DropdownMenuItem
            data-side-pane-add-item="browser"
            onSelect={() => {
              onOpenBrowserTab();
            }}
          >
            <GlobeIcon className="size-4" />
            <span>{intl.formatMessage({ id: "browser.title" })}</span>
          </DropdownMenuItem>
        ) : null}
        {supportsEmbeddedBrowser ? (
          <DropdownMenuItem
            data-side-pane-add-item="browser-temporary"
            onSelect={() => {
              void onOpenTemporarySession();
            }}
          >
            <EyeOffIcon className="size-4" />
            <span>Temporary session</span>
          </DropdownMenuItem>
        ) : null}
        {openBackgroundTasks ? (
          <DropdownMenuItem
            data-side-pane-add-item="background-tasks"
            onSelect={openBackgroundTasks}
          >
            <ActivityIcon className="size-4" />
            <span>{intl.formatMessage({ id: "sidePane.backgroundTasks" })}</span>
          </DropdownMenuItem>
        ) : null}
        {openAgentOffice ? (
          <DropdownMenuItem
            data-side-pane-add-item="agent-office"
            onSelect={openAgentOffice}
          >
            <Building2Icon className="size-4" />
            <span>{intl.formatMessage({ id: "sidePane.agentOffice" })}</span>
          </DropdownMenuItem>
        ) : null}
        {openSessionInfo ? (
          <DropdownMenuItem data-side-pane-add-item="session-info" onSelect={openSessionInfo}>
            <InfoIcon className="size-4" />
            <span>{intl.formatMessage({ id: "sidePane.sessionInfo" })}</span>
          </DropdownMenuItem>
        ) : null}
        {openDeviceScreen ? (
          <DropdownMenuItem data-side-pane-add-item="device-screen" onSelect={openDeviceScreen}>
            <SmartphoneIcon className="size-4" />
            <span>{intl.formatMessage({ id: "sidePane.deviceScreen" })}</span>
          </DropdownMenuItem>
        ) : null}
        {onOpenRunDebug && !isOfficeMode ? (
          <DropdownMenuItem data-side-pane-add-item="run-debug" onSelect={() => onOpenRunDebug()}>
            <BugPlayIcon className="size-4" />
            <span>{intl.formatMessage({ id: "sidePane.runDebug" })}</span>
          </DropdownMenuItem>
        ) : null}
        {onOpenFindInFiles ? (
          <DropdownMenuItem
            data-side-pane-add-item="find-in-files"
            onSelect={() => onOpenFindInFiles()}
          >
            <SearchIcon className="size-4" />
            <span>{intl.formatMessage({ id: "sidePane.findInFiles" })}</span>
          </DropdownMenuItem>
        ) : null}
        {onOpenSpecs ? (
          <DropdownMenuItem data-side-pane-add-item="specs" onSelect={() => onOpenSpecs()}>
            <FileTextIcon className="size-4" />
            <span>{intl.formatMessage({ id: "sidePane.specs" })}</span>
          </DropdownMenuItem>
        ) : null}
        {onOpenNotes ? (
          <DropdownMenuItem data-side-pane-add-item="notes" onSelect={() => onOpenNotes()}>
            <NotebookPenIcon className="size-4" />
            <span>{intl.formatMessage({ id: "sidePane.notes" })}</span>
          </DropdownMenuItem>
        ) : null}
        {developerToolsEnabled ? (
          <DropdownMenuItem
            data-side-pane-add-item="developer-tools"
            onSelect={() => {
              onOpenDeveloperTools();
            }}
          >
            <BugIcon className="size-4" />
            <span>{intl.formatMessage({ id: "developerTools.title" })}</span>
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const openTabLauncherItemById: Record<OpenTabLauncherItemId, OpenTabLauncherItem> = {
    "selection-side-conversation": {
      id: "selection-side-conversation",
      label: intl.formatMessage({ id: "sidePane.selectionChat" }),
      icon: MessageSquareTextIcon,
      onOpen: onOpenSelectionSideConversation,
    },
    review: {
      id: "review",
      label: intl.formatMessage({ id: "sidePane.review" }),
      icon: FileDiffIcon,
      onOpen: onOpenReviewTab,
    },
    terminal: {
      id: "terminal",
      label: intl.formatMessage({ id: "terminal.title" }),
      icon: SquareTerminalIcon,
      onOpen: onOpenTerminalTab,
    },
    browser: {
      id: "browser",
      label: intl.formatMessage({ id: "browser.title" }),
      icon: GlobeIcon,
      onOpen: onOpenBrowserTab,
    },
    "run-debug": {
      id: "run-debug",
      label: intl.formatMessage({ id: "sidePane.runDebug" }),
      icon: BugPlayIcon,
      onOpen: () => onOpenRunDebug?.(),
    },
    "developer-tools": {
      id: "developer-tools",
      label: intl.formatMessage({ id: "developerTools.title" }),
      icon: BugIcon,
      onOpen: onOpenDeveloperTools,
    },
  };
  const openTabLauncherItems: OpenTabLauncherItem[] = resolveOpenTabLauncherItemIds({
    canOpenSelectionSideConversation,
    developerToolsEnabled,
    hasReviewTab,
    supportsEmbeddedBrowser,
    supportsRunDebug: Boolean(onOpenRunDebug) && !isOfficeMode,
  })
    .filter((itemId) => !isOfficeMode || (itemId !== "terminal" && itemId !== "review"))
    .map((itemId) => openTabLauncherItemById[itemId])
    .concat(experimentalTools ? [
      {
        id: "whiteboard",
        label: intl.formatMessage({ id: "whiteboard.title" }),
        icon: PaletteIcon,
        onOpen: onOpenWhiteboard,
      },
    ] : [])
    .concat(
      openDesignCanvas
        ? [{ id: "design-canvas", label: "Design canvas", icon: LayoutTemplateIcon, onOpen: openDesignCanvas }]
        : [],
    )
    .concat(
      openBackgroundTasks
        ? [
            {
              id: "background-tasks",
              label: intl.formatMessage({ id: "sidePane.backgroundTasks" }),
              icon: ActivityIcon,
              onOpen: openBackgroundTasks,
            },
          ]
        : [],
    )
    .concat(
      openAgentOffice
        ? [
            {
              id: "agent-office",
              label: intl.formatMessage({ id: "sidePane.agentOffice" }),
              icon: Building2Icon,
              onOpen: openAgentOffice,
            },
          ]
        : [],
    )
    .concat(
      onOpenFindInFiles
        ? [
            {
              id: "find-in-files",
              label: intl.formatMessage({ id: "sidePane.findInFiles" }),
              icon: SearchIcon,
              onOpen: () => onOpenFindInFiles(),
            },
          ]
        : [],
    )
    .concat(
      onOpenSpecs
        ? [
            {
              id: "specs",
              label: intl.formatMessage({ id: "sidePane.specs" }),
              icon: FileTextIcon,
              onOpen: () => onOpenSpecs(),
            },
          ]
        : [],
    )
    .concat(
      onOpenNotes
        ? [
            {
              id: "notes",
              label: intl.formatMessage({ id: "sidePane.notes" }),
              icon: NotebookPenIcon,
              onOpen: () => onOpenNotes(),
            },
          ]
        : [],
    );
  const closeSidePaneButton = isVisible ? (
    <div className="flex shrink-0 items-center gap-0.5 [app-region:no-drag]">
      <div className="flex shrink-0 items-center @max-[340px]/side-pane:hidden">{areaControls}</div>
      {/* Split right and Split down live only in the labeled "More pane actions" menu (council round 2: no icon-only
          clusters in the strip); each is also a command palette entry. */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            ref={moreActionsRef as never}
            type="button"
            variant="ghost-muted"
            size="xs"
            aria-label="More pane actions"
            title="More pane actions"
            data-testid="side-pane-more-actions"
            className="gap-1 text-ui-sm font-medium text-foreground-subtle hover:text-foreground"
          >
            <EllipsisIcon className="size-3.5" aria-hidden="true" />
            <span className="hidden @[520px]/side-pane:inline">More pane actions</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-52"
          onCloseAutoFocus={(event) => {
            if (pendingOverviewRef.current) {
              event.preventDefault();
              pendingOverviewRef.current = false;
              requestTabOverview();
            } else if (focusToolsAfterMenuRef.current) {
              event.preventDefault();
              focusToolsAfterMenuRef.current = false;
              regionContainerRef.current?.querySelector<HTMLElement>("[data-testid=workbench-tools-landing] h2")?.focus({ preventScroll: true });
            }
          }}
        >
          <DropdownMenuItem
            data-testid="side-pane-menu-tab-overview"
            onSelect={() => { pendingOverviewRef.current = true; }}
          >
            <SearchIcon className="size-4" />
            <span>Search tabs</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            data-testid="side-pane-menu-open-surface"
            onSelect={() => {
              focusToolsAfterMenuRef.current = true;
              setToolsLandingScope(currentToolsScope);
            }}
          >
            <PanelsTopLeftIcon className="size-4" />
            <span>Open a surface</span>
          </DropdownMenuItem>
          {onSplitRegion ? (
            <>
              <DropdownMenuItem
                data-testid="side-pane-menu-split-right"
                disabled={groups.length >= 4}
                onSelect={() => onSplitRegion("horizontal")}
              >
                <Columns2Icon className="size-4" />
                <span>Split right</span>
              </DropdownMenuItem>
              <DropdownMenuItem
                data-testid="side-pane-menu-split-down"
                disabled={groups.length >= 4}
                onSelect={() => onSplitRegion("vertical")}
              >
                <Rows2Icon className="size-4" />
                <span>Split down</span>
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {onCloseSidePane && !hideCloseToggle ? (
        <WorkspaceSidePaneToggleButton
          isSidePaneOpen
          dock={dock}
          onToggleSidePane={onCloseSidePane}
          shortcutLabel={toggleSidePaneShortcutLabel}
        />
      ) : null}
    </div>
  ) : null;
  const openLandingAction = (action: () => void) => () => {
    setToolsLandingScope(null);
    action();
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active && active !== document.body) return;
      document.querySelector<HTMLElement>("[data-side-pane-tab-id][data-active]")?.focus({ preventScroll: true });
    });
  };
  const existingReviewTab = visibleTabs.find((tab) => tab.type === "git");
  const openChanges = () => existingReviewTab ? activatePaneTab(existingReviewTab.id) : onOpenReviewTab();
  const hasVisibleTab = (type: string) => visibleTabs.some((tab) => tab.type === type);
  // One flattened, deduplicated Tools list (specs/editor-workspace.md): the project
  // tools first in their former toolbar order, then the page/chat starters, then every
  // remaining launcher item the old More tools menu held. Each entry keeps its existing
  // owner callback; availability still comes from the launcher resolution above.
  const launcherById = new Map(openTabLauncherItems.map((item) => [item.id, item]));
  const launcherAction = (id: OpenTabLauncherItem["id"], activeType?: string): WorkbenchToolAction[] => {
    const item = launcherById.get(id);
    if (!item) return [];
    launcherById.delete(id);
    return [{ ...item, onOpen: openLandingAction(item.onOpen), ...(activeType ? { active: hasVisibleTab(activeType) } : {}) }];
  };
  const landingActions: WorkbenchToolAction[] = [
    { id: "files", label: "Files", icon: FolderOpenIcon, description: intl.formatMessage({ id: "sidePane.toolDescription.files" }), onOpen: openLandingAction(() => onOpenFiles?.()), active: Boolean(isFilesOpen), ...(toolsReadOnlyReason || !onOpenFiles ? { disabledReason: toolsReadOnlyReason ?? "Files are unavailable in this view" } : {}) },
    ...launcherAction("find-in-files", "find-in-files"),
    { id: "review", label: "Changes", icon: FileDiffIcon, description: intl.formatMessage({ id: "sidePane.toolDescription.changes" }), onOpen: openLandingAction(openChanges), active: hasVisibleTab("git"), ...(isOfficeMode ? { disabledReason: "Changes are available in Code mode" } : {}) },
    { id: "terminal", label: "Terminal", icon: SquareTerminalIcon, description: intl.formatMessage({ id: "sidePane.toolDescription.terminal" }), onOpen: openLandingAction(onOpenTerminalTab), active: hasVisibleTab("terminal"), ...(isOfficeMode ? { disabledReason: "Terminal is available in Code mode" } : {}) },
    ...launcherAction("run-debug", "run-debug"),
    { id: "preview", label: "Preview", icon: PanelTopIcon, description: intl.formatMessage({ id: "sidePane.toolDescription.preview" }), onOpen: openLandingAction(() => onTogglePreview?.()), active: hasVisibleTab("browser"), ...(!supportsEmbeddedBrowser || !onTogglePreview ? { disabledReason: !supportsEmbeddedBrowser ? "Embedded pages are unavailable on this platform" : "Preview is unavailable in this view" } : {}) },
    ...(openDeviceScreen
      ? [{ id: "device-screen", label: intl.formatMessage({ id: "sidePane.deviceScreen" }), icon: SmartphoneIcon, onOpen: openLandingAction(openDeviceScreen), active: hasVisibleTab("device-screen") }]
      : []),
    // specs/agent-office.md: direct primary entries in the same flattened list.
    { id: "session-info", label: "Session info", icon: InfoIcon, description: intl.formatMessage({ id: "sidePane.toolDescription.sessionInfo" }), onOpen: openSessionInfo ? openLandingAction(openSessionInfo) : () => undefined, active: hasVisibleTab("session-info"), ...(openSessionInfo ? {} : { disabledReason: "Open a task to see its session" }) },
    // specs/design-canvas.md, "Opening": always listed so a draft can discover it; disabled with a reason.
    { id: "design-canvas", label: "Design canvas", icon: LayoutTemplateIcon, description: intl.formatMessage({ id: "sidePane.toolDescription.designCanvas" }), onOpen: openDesignCanvas ? openLandingAction(openDesignCanvas) : () => undefined, ...(openDesignCanvas ? {} : { disabledReason: intl.formatMessage({ id: activeTaskId ? "sidePane.designCanvas.unavailable" : "sidePane.designCanvas.needsTask" }) }) },
    ...(experimentalTools ? [
      { id: "agent-office", label: "Agent office", icon: Building2Icon, onOpen: openAgentOffice ? openLandingAction(openAgentOffice) : () => undefined, active: hasVisibleTab("agent-office"), ...(openAgentOffice ? {} : { disabledReason: "Open a task to see its agents" }) },
      { id: "debate-room", label: "Debate room", icon: MessagesSquareIcon, onOpen: onOpenRooms ? openLandingAction(() => onOpenRooms({ create: true, preset: "debate" })) : () => undefined, ...(onOpenRooms ? {} : { disabledReason: "Rooms need a local project" }) },
      { id: "work-chat", label: "Work chat", icon: MessagesSquareIcon, onOpen: onOpenWorkChat ? openLandingAction(onOpenWorkChat) : () => undefined, active: hasVisibleTab("work-chat"), ...(onOpenWorkChat ? {} : { disabledReason: "Work chat needs a local project" }) },
    ] : []),
    { id: "browser", label: "New page", icon: GlobeIcon, description: intl.formatMessage({ id: "sidePane.toolDescription.newPage" }), onOpen: openLandingAction(onOpenBrowserTab), ...(!supportsEmbeddedBrowser ? { disabledReason: "Embedded pages are unavailable on this platform" } : {}) },
    { id: "browser-temporary", label: "Temporary session", icon: EyeOffIcon, description: intl.formatMessage({ id: "sidePane.toolDescription.temporarySession" }), onOpen: openLandingAction(() => void onOpenTemporarySession()), ...(!supportsEmbeddedBrowser ? { disabledReason: "Embedded pages are unavailable on this platform" } : {}) },
    { id: "selection-side-conversation", label: "Side chat", icon: MessageSquareTextIcon, description: intl.formatMessage({ id: "sidePane.toolDescription.sideChat" }), onOpen: openLandingAction(onOpenSelectionSideConversation), ...(toolsReadOnlyReason || !canOpenSelectionSideConversation ? { disabledReason: toolsReadOnlyReason ?? selectionSideConversationDisabledReason ?? "Open a chat to start a side chat" } : {}) },
    // The rest of the former More tools menu (background tasks, whiteboard, design
    // canvas, developer tools, and any future launcher item), in launcher order.
    ...[...launcherById.values()]
      .filter((item) => item.id !== "review" && item.id !== "terminal" && item.id !== "browser" && item.id !== "selection-side-conversation" && item.id !== "agent-office" && item.id !== "design-canvas")
      .map((item) => ({ ...item, onOpen: openLandingAction(item.onOpen) })),
  ];
  const changedFileCount = new Set(
    [gitState.datasets?.unstaged, gitState.datasets?.staged]
      .flatMap((dataset) => dataset?.sections.flatMap((section) => section.changes) ?? [])
      .map((change) => change.workspaceRelativePath),
  ).size;
  const overviewModel = buildSidePaneOverview({
    outputs: landingOutputs?.taskId === activeTaskId ? landingOutputs.outputs : [],
    changedFilePaths: [...new Set(
      [gitState.datasets?.unstaged, gitState.datasets?.staged]
        .flatMap((dataset) => dataset?.sections.flatMap((section) => section.changes) ?? [])
        .map((change) => change.workspaceRelativePath),
    )],
    workspacePath: workspaceAbsPath,
  });
  const overviewItems = (entries: SidePaneOverviewEntry[]) => entries.map((entry) => ({
    id: entry.id,
    label: entry.label,
    ...(entry.detail ? { detail: entry.detail } : {}),
    onOpen: openLandingAction(() => {
      if (entry.target.type === "link") onOpenBrowserUrl(entry.target.url);
      else onOpenCodeViewer({ type: "file", title: entry.target.title, path: entry.target.path });
    }),
  }));
  const landingPage = (headerControls?: React.ReactNode, onBack?: () => void) => (
    <ServiceProvider services={services}>
      <WorkbenchToolsLanding
        workspacePath={workspaceAbsPath}
        workspaceIdentity={workspaceIdentity}
        remoteSessionId={workspaceRemoteSessionId}
        actions={landingActions}
        recent={recentClosedSidePaneTabs.map(({ tab }) => ({
          id: tab.id,
          label: getSidePaneTabTitle(tab, intl.formatMessage),
          ...(tab.type === "browser" && tab.initialUrl ? { detail: tab.initialUrl } : {}),
          onOpen: openLandingAction(() => onReopenClosedTab(tab.id)),
        }))}
        overview={activeTaskId ? [
          { title: "Artifacts", items: overviewItems(overviewModel.artifacts), more: overviewModel.totals.artifacts - overviewModel.artifacts.length },
          { title: "Changed files", items: overviewItems(overviewModel.changedFiles), more: overviewModel.totals.changedFiles - overviewModel.changedFiles.length },
          { title: "Links", items: overviewItems(overviewModel.links), more: overviewModel.totals.links - overviewModel.links.length },
        ] : undefined}
        suggestions={!isOfficeMode && !gitState.loading && !gitState.error && gitState.workspaceKey === workspaceKey && changedFileCount > 0 ? [{
          id: "review-workspace-changes",
          label: `Review ${changedFileCount} changed ${changedFileCount === 1 ? "file" : "files"}`,
          detail: "Current workspace changes",
          onOpen: openLandingAction(openChanges),
        }] : []}
        suggestionStatus={gitState.loading ? "Checking workspace changes…" : gitState.error ? "Workspace suggestions are unavailable." : undefined}
        headerControls={headerControls}
        onBack={onBack}
        onOpenToolSettings={onOpenToolSettings}
        sessionId={activeTaskId}
        onSelectPlugin={onSelectPlugin}
        onOpenFilesFolderFile={(path) => onOpenCodeViewer({ type: "file", title: path.split(/[\\/]/u).pop() ?? path, path })}
      />
    </ServiceProvider>
  );
  const openTabLauncher = landingPage(closeSidePaneButton);
  const unsplitEmptyState = emptyState ? (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1">{emptyState}</div>
    </div>
  ) : (
    openTabLauncher
  );
  const renderEmptyRegion = (region: SidePaneRegion) => (
    <SidePaneEmptyRegion
      region={region}
      key={region}
      style={sidePaneGroupContentStyle(geometry.groups.get(region)!)}
      onFocusRegion={onFocusRegion}
      actions={[
        ...(onOpenFiles
          ? [
              {
                id: "files",
                label: "Open files",
                icon: <FolderOpenIcon className="size-4" aria-hidden="true" />,
                onOpen: onOpenFiles,
              },
            ]
          : []),
        ...openTabLauncherItems.map((item) => {
          const Icon = item.icon;
          return {
            id: item.id,
            label: item.label,
            icon: <Icon className="size-4" aria-hidden="true" />,
            onOpen: item.onOpen,
          };
        }),
      ]}
    />
  );
  const sidePaneTabOverview = (
    <SidePaneTabOverview
      openRequestId={overviewRequest.id}
      anchorRef={overviewRequest.anchored ? moreActionsRef : null}
      tabs={visibleTabs}
      activeTabId={visibleActiveTabId}
      recentClosedTabs={recentClosedSidePaneTabs}
      labels={{
        title: intl.formatMessage({ id: "sidePane.tabOverview" }),
        searchPlaceholder: intl.formatMessage({
          id: "sidePane.searchTabs",
        }),
        openTabs: intl.formatMessage({ id: "sidePane.openTabs" }),
        recentlyClosedTabs: intl.formatMessage({
          id: "sidePane.recentlyClosedTabs",
        }),
        noResults: intl.formatMessage({ id: "sidePane.noTabsFound" }),
        closeTab: (title) => intl.formatMessage({ id: "sidePane.closeTab" }, { title }),
        relativeTime: (timestamp) => formatTaskRelativeTime(timestamp, intl),
        browserTitle: intl.formatMessage({ id: "browser.title" }),
        reviewTitle: intl.formatMessage({ id: "sidePane.review" }),
        codeViewerTitle: intl.formatMessage({ id: "codeViewer.title" }),
        treemappingTitle: intl.formatMessage({ id: "treemapping.title" }),
        whiteboardTitle: intl.formatMessage({ id: "whiteboard.title" }),
        modelTrajectoryTitle: intl.formatMessage({
          id: "modelTrajectory.title",
        }),
        developerToolsTitle: intl.formatMessage({
          id: "developerTools.title",
        }),
        terminalTitle: intl.formatMessage({ id: "terminal.title" }),
        subagentTypeLabel: intl.formatMessage({ id: "sidePane.subagent" }),
        subagentDirectoryTitle: intl.formatMessage({
          id: "sidePane.subagentDirectory",
        }),
        selectionChatTitle: intl.formatMessage({
          id: "sidePane.selectionChat",
        }),
        planTitle: intl.formatMessage({ id: "planTool.panel.planTab" }),
        workflowRunTitle: intl.formatMessage({ id: "sidePane.workflowRun" }),
        workflowDirectoryTitle: intl.formatMessage({ id: "sidePane.workflowDirectory" }),
        workflowActorTitle: intl.formatMessage({ id: "sidePane.workflowActor" }),
        workflowScriptTitle: intl.formatMessage({ id: "sidePane.workflowScript" }),
        workflowArtifactTitle: intl.formatMessage({ id: "sidePane.workflowArtifact" }),
        backgroundTasksTitle: intl.formatMessage({ id: "sidePane.backgroundTasks" }),
        deviceScreenTitle: intl.formatMessage({ id: "sidePane.deviceScreen" }),
        runDebugTitle: intl.formatMessage({ id: "sidePane.runDebug" }),
        findInFilesTitle: intl.formatMessage({ id: "sidePane.findInFiles" }),
        specsTitle: intl.formatMessage({ id: "sidePane.specs" }),
        notesTitle: intl.formatMessage({ id: "sidePane.notes" }),
      }}
      onActivateTab={activatePaneTab}
      onCloseTab={closePaneTab}
      onReopenClosedTab={onReopenClosedTab}
    />
  );
  const draggingTab = draggingTabId
    ? (visibleTabs.find((tab) => tab.id === draggingTabId) ?? null)
    : null;

  const edgeRailEnabled = useEdgeRailStore((state) => state.enabled);
  const railClusters = edgeRailEnabled
    ? buildRailClusters(
        groups.map((group) => ({
          region: group.region,
          activeTabId: group.activeTabId,
          tabs: group.tabs.map((groupTab) => ({
            id: groupTab.id,
            title: getSidePaneTabTitle(groupTab, intl.formatMessage),
          })),
        })),
      )
    : [];
  const foldRailGroup = (region: string) => {
    if (isSplit) {
      const regionId = region as SidePaneRegion;
      if (onCloseRegion) onCloseRegion(regionId);
      else if (regionId === "lower") onCloseLowerRegion?.();
      return;
    }
    onCloseSidePane?.();
  };

  // Dropping a rail icon on a boundary creates a group after the cluster's group and moves the tool into it.
  const createRailPane = (tabId: string, afterRegion: string) => {
    if (!onSplitRegion || !onMoveTab || groups.length >= 4) return;
    const used = new Set<string>(groups.map((group) => group.region));
    const created = (["upper", "lower", "third", "fourth"] as const).find((region) => !used.has(region));
    if (!created) return;
    onSplitRegion("vertical", afterRegion as SidePaneRegion);
    onMoveTab(tabId, created);
  };

  const panelContent = (
    <div
      aria-hidden={!isVisible}
      // A collapsed pane keeps its tabs mounted but must not take focus or presses
      // (specs/browser-use.md, "Side pane tabs opened before the task exists").
      inert={!isVisible && !isScreenshotSurfaceActive ? true : undefined}
      data-workspace-side-frame="true"
      className={cn(
        // Independent external boxes are placed on the content layer: closed still retained Browser Guest and tab For example, the panel does not change the durable boundaries.
        "@container/side-pane relative h-full overflow-hidden bg-background",
        railClusters.length > 0 && (dock === "left" ? "pl-7" : "pr-7"),
        // After the closing transition the collapsed pane is hidden as well as inert.
        !isVisible && !isScreenshotSurfaceActive && lockedContentWidthPx === null && "invisible",
        frameClassName,
      )}
      style={lockedContentStyle}
    >
      <ScopedErrorBoundary
        scope="workspace-side-pane"
        resetKeys={[workspaceKey, ...groups.map((group) => group.activeTabId)]}
        variant="panel"
        className="h-full"
      >
        {hasRenderedSidePane && sidePaneState ? (
          <div className="flex h-full min-h-0 flex-col">
            {visibleTabs.length === 0 && !isSplit ? unsplitEmptyState : null}
            {/* sidePaneState is a workspace-level registry. When switching tasks, visibleTabs may be empty
                while preserving session-scoped tabs. Keep TabsContent mounted but hidden so drafts and state are retained. */}
            <div
              className={cn(
                "min-h-0 flex-1",
                visibleTabs.length === 0 && !isSplit && !screenshotSurfaceRequest && "hidden",
              )}
            >
              <DndContext
                sensors={tabDragSensors}
                collisionDetection={closestCenter}
                onDragStart={handleTabDragStart}
                onDragEnd={handleTabDragEnd}
                onDragCancel={handleTabDragCancel}
              >
                <Tabs
                  value={visibleActiveTabId}
                  onValueChange={activatePaneTab}
                  className="relative h-full gap-0"
                >
                  <TabsList
                    // The bar also holds the search, add and collapse buttons, which a tablist may not
                    // contain; it is a toolbar and the tab strip below is the tablist.
                    role="toolbar"
                    aria-label={intl.formatMessage({ id: "a11y.sidePane.toolbar" })}
                    style={captionControlsStyle}
                    className={cn(
                      "flex justify-start w-full rounded-none p-0 border-0 border-b border-border bg-transparent shadow-none !h-10 overflow-hidden",
                      windowControlsInsetClass,
                      // The shell owns the drag backdrop; the tab strip only excludes controls.
                      isDesktop &&
                        "[&_button]:[app-region:no-drag] [&_[data-side-pane-tab-id]]:[app-region:no-drag]",
                    )}
                  >
                    <div className="flex items-center justify-start flex-1 min-w-0">
                      <div ref={overviewTriggerWrapRef} className="hidden">
                        {sidePaneTabOverview}
                      </div>
                      {visibleTabs.length > 0 ? (
                        <SessionActivityBar tabs={visibleTabs} activeTabId={visibleActiveTabId} onActivateTab={activatePaneTab} />
                      ) : null}
                      {!isSplit ? (
                        <SidePaneRegionDropArea
                          region={primaryGroup?.region ?? "upper"}
                          className="flex h-10 min-w-16 flex-1 items-center"
                        >
                          <div
                            ref={tabsScrollViewportRef}
                            data-side-pane-tabs-viewport=""
                            className={cn(
                              "min-w-0 flex-1 overflow-x-auto !scrollbar-hide h-10 items-center",
                              upperTabs.length > 1 &&
                                tabsScrollMaskEdges.left &&
                                tabsScrollMaskEdges.right &&
                                "[mask-image:linear-gradient(to_right,transparent_0%,black_28px,black_calc(100%-28px),transparent_100%)] [-webkit-mask-image:linear-gradient(to_right,transparent_0%,black_28px,black_calc(100%-28px),transparent_100%)]",
                              upperTabs.length > 1 &&
                                tabsScrollMaskEdges.left &&
                                !tabsScrollMaskEdges.right &&
                                "[mask-image:linear-gradient(to_right,transparent_0%,black_28px,black_100%)] [-webkit-mask-image:linear-gradient(to_right,transparent_0%,black_28px,black_100%)]",
                              upperTabs.length > 1 &&
                                !tabsScrollMaskEdges.left &&
                                tabsScrollMaskEdges.right &&
                                "[mask-image:linear-gradient(to_right,black_0%,black_calc(100%-28px),transparent_100%)] [-webkit-mask-image:linear-gradient(to_right,black_0%,black_calc(100%-28px),transparent_100%)]",
                            )}
                          >
                            {/* tab strip Fixed full rolling viewport: each of tab first from 156px The extent is reduced
                            60px,Only the smallest width and still beyond viewport It is only time to produce horizontal rolling. */}
                            <div
                              ref={tabsScrollContentRef}
                              data-side-pane-tabs-content=""
                              className="flex w-full min-w-full gap-0.5 py-1.5"
                            >
                              <div
                                role="tablist"
                                aria-label={intl.formatMessage({ id: "a11y.sidePane.tabs" })}
                                aria-orientation="horizontal"
                                className="contents"
                              >
                                <SortableContext
                                  items={upperTabs.map((tab) => tab.id)}
                                  strategy={horizontalListSortingStrategy}
                                >
                                  {upperTabs.map((tab) =>
                                    renderTabTrigger(
                                      tab,
                                      primaryGroup?.region ?? "upper",
                                      upperTabs,
                                      visibleActiveTabId,
                                    ),
                                  )}
                                </SortableContext>
                              </div>
                            </div>
                          </div>
                        </SidePaneRegionDropArea>
                      ) : (
                        <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle">
                          {groups.length} groups
                        </span>
                      )}

                      <div className="ml-auto flex h-full shrink-0 items-center gap-0.5 px-1">
                        {addTabMenu}
                        {closeSidePaneButton}
                      </div>
                    </div>
                    {/* Expand Panel The button first notes the reservation as requested, the logic related has been deleted.
                <div className="flex h-full shrink-0 items-center pl-1.5 pr-2">
                  <ControlHintTooltip title="" side="bottom" align="end">
                    <Button type="button" variant="ghost" size="icon-sm" aria-label="">
                      Expand Panel
                    </Button>
                  </ControlHintTooltip>
                </div>
                */}
                  </TabsList>

                  <div ref={regionContainerRef} className="relative min-h-0 flex-1 isolate">
                    {isToolsLandingOpen ? <div className="absolute inset-0 z-50">{landingPage(undefined, closeToolsLanding)}</div> : null}
                    {isSplit && !isToolsLandingOpen
                      ? groups
                          .filter((group) => group.tabs.length === 0)
                          .map((group) => renderEmptyRegion(group.region))
                      : null}
                    {tabs.map((tab) => {
                      if (
                        (tab.type === "browser" || tab.type === "browser-use") &&
                        !shouldMountBrowserTabGuest(tab)
                      ) {
                        return (
                          <SuspendedBrowserSidePaneContent
                            key={tab.id}
                            tab={tab}
                            isShown={isTabShown(tab.id)}
                            regionStyle={regionStyleFor(tab)}
                          />
                        );
                      }
                      if (tab.type === "browser-use") {
                        return (
                          <BrowserUseSidePaneContent
                            key={tab.id}
                            tab={tab}
                            isPanelVisible={isVisible}
                            isSelected={isTabShown(tab.id)}
                            regionStyle={regionStyleFor(tab)}
                            isCurrentTask={tab.sessionId === sidePaneOwnerId}
                            screenshotSurfaceRequest={
                              screenshotSurfaceTab?.id === tab.id ? screenshotSurfaceRequest : null
                            }
                            // restoring guest The Complete history by main in did-attach Then write;
                            // renderer Consumption at the same time initialUrl You will first submit the navigation Chromium Refusing restore.
                            initialUrl={
                              tab.residency === "restoring" ? undefined : browserRestoreUrls[tab.id]
                            }
                            workspacePath={workspaceAbsPath}
                            workspaceIdentity={workspaceIdentity}
                            ownerSessionId={sidePaneOwnerId ?? undefined}
                            residencyGeneration={tab.residencyGeneration}
                            onEndTemporarySession={onEndTemporarySession}
                            onUrlChange={(url) => onBrowserUrlChange(tab.id, url)}
                            onPageMetadataChange={(metadata) =>
                              onBrowserPageMetadataChange(tab.id, metadata)
                            }
                          />
                        );
                      }
                      const humanSurfaceRequest =
                        tab.type === "browser" && screenshotSurfaceTab?.id === tab.id
                          ? screenshotSurfaceRequest
                          : null;
                      const popoutEntry = sidePanePopouts.get(tab.id);
                      const popoutTitle = getSidePaneTabTitle(tab, intl.formatMessage);
                      const isPaneVisible = isVisible || Boolean(popoutEntry);
                      const isPaneSelected = isTabShown(tab.id) || Boolean(popoutEntry);
                      const renderPreviewHeavyContent =
                        tab.type === "code-viewer" &&
                        shouldRenderPreviewPaneHeavyContent({
                          isActiveTab: isPaneSelected,
                          isPdfPreview:
                            tab.source.type === "pdf" ||
                            (tab.source.type === "file" && isPdfPreviewPath(tab.source.path)),
                          isMediaPreview:
                            tab.source.type === "media" ||
                            (tab.source.type === "file" &&
                              inferMediaPreview(tab.source.path) !== null),
                          isResizeSettling: isWindowResizeSettling,
                          isSidePaneVisible: isPaneVisible,
                          hasRenderedHeavyContent: heavyRenderedTabIdsRef.current.has(tab.id),
                          visibleInlineSizePx: popoutEntry
                            ? sidePanePopouts.getContentWidth(tab.id)
                            : sidePaneVisibleInlineSizePx,
                        });
                      if (renderPreviewHeavyContent) {
                        // Latch: once rendered, the heavy body stays mounted across
                        // pane reopens and Code focus (animatedSidePanePanelModel).
                        heavyRenderedTabIdsRef.current.add(tab.id);
                      }
                      const portalHost = sidePanePopouts.getPortalHost(tab.id);
                      return (
                        <TabsContent
                          key={tab.id}
                          value={tab.id}
                          forceMount
                          onPointerDownCapture={() => onFocusRegion?.(regionOfTab(tab.id))}
                          onFocusCapture={() => onFocusRegion?.(regionOfTab(tab.id))}
                          // Region-aware state and explicit ids (specs/side-pane-layout.md): a tab keeps
                          // this element when it moves between regions, only its position changes.
                          data-state={isTabShown(tab.id) ? "active" : "inactive"}
                          id={sidePaneTabDomIds(tab.id).panel}
                          aria-labelledby={sidePaneTabDomIds(tab.id).tab}
                          aria-hidden={humanSurfaceRequest ? true : undefined}
                          inert={humanSurfaceRequest ? true : undefined}
                          style={
                            humanSurfaceRequest
                              ? {
                                  position: "fixed",
                                  left: 0,
                                  top: 0,
                                  width: humanSurfaceRequest.viewport.width,
                                  height: humanSurfaceRequest.viewport.height + 48,
                                  maxWidth:
                                    humanSurfaceRequest.surfaceScaleMode === "unscaled"
                                      ? undefined
                                      : "100vw",
                                  maxHeight:
                                    humanSurfaceRequest.surfaceScaleMode === "unscaled"
                                      ? undefined
                                      : "100vh",
                                  pointerEvents: "none",
                                  opacity: 0.001,
                                }
                              : regionStyleFor(tab)
                          }
                          className={cn(
                            "relative z-10 h-full min-h-0 bg-background",
                            !humanSurfaceRequest && "data-[state=inactive]:hidden",
                          )}
                        >
                          <div className="relative h-full min-h-0 overflow-hidden">
                            <div
                              ref={(slot) => sidePanePopouts.setSourceSlot(tab.id, slot)}
                              className="absolute inset-0 min-h-0"
                            />
                            {popoutEntry ? (
                              <div className="absolute inset-0 z-10">
                                <DetachedSidePanePlaceholder
                                  title={popoutTitle}
                                  label={intl.formatMessage({ id: "sidePane.popOutPending" })}
                                  dockLabel={intl.formatMessage({ id: "sidePane.dockBack" })}
                                  onDock={() => sidePanePopouts.dock(tab.id)}
                                />
                              </div>
                            ) : null}
                          </div>
                          {popoutEntry ? (
                            <SidePanePopoutChromePortal entry={popoutEntry}>
                              <QuickQuoteToolbar ownerDocument={popoutEntry.overlayTarget.ownerDocument} />
                              <SidePanePopoutChrome
                                title={popoutTitle}
                                dockLabel={intl.formatMessage({ id: "sidePane.dockBack" })}
                                onDock={() => sidePanePopouts.dock(tab.id)}
                              />
                            </SidePanePopoutChromePortal>
                          ) : null}
                          <SidePanePopoutPortal host={portalHost} entry={popoutEntry}>
                            {tab.type === "device-screen" ? (
                              <DeviceScreenSidePane
                                tab={tab}
                                visible={isPaneVisible && isPaneSelected}
                                workspacePath={workspaceAbsPath}
                                {...(workspaceIdentity ? { workspaceIdentity } : {})}
                                {...(isDesktop && !popoutEntry ? { onDetach: () => popOutPaneTab(tab.id) } : {})}
                              />
                            ) : tab.type === "background-tasks" ? (
                              <BackgroundTasksSidePane
                                tab={tab}
                                visible={isPaneVisible && isPaneSelected}
                                onOpenBackgroundBash={onOpenBackgroundBash}
                                onOpenSubagentSession={onOpenSubagentSession}
                                onOpenWorkflowRun={onOpenWorkflowRun}
                                onOpenBrowserUrl={onOpenBrowserUrl}
                                onOpenTerminalAt={isOfficeMode ? undefined : onOpenTerminalAt}
                              />
                            ) : tab.type === "session-info" ? (
                              <ServiceProvider services={services}>
                                <SessionInfoSidePane
                                  tab={tab}
                                  visible={isPaneVisible && isPaneSelected}
                                  gitSummary={gitState.summary ?? null}
                                  {...(workspaceRemoteHostLabel ? { remoteHostLabel: workspaceRemoteHostLabel } : {})}
                                  onOpenCodeViewer={onOpenCodeViewer}
                                  onOpenBrowserUrl={onOpenBrowserUrl}
                                  onOpenReviewTab={isOfficeMode ? undefined : openChanges}
                                  onOpenBackgroundTasks={onOpenBackgroundTasks}
                                />
                              </ServiceProvider>
                            ) : tab.type === "agent-office" ? (
                              <AgentOfficeSidePane
                                tab={tab}
                                visible={isPaneVisible && isPaneSelected}
                                onOpenSubagentSession={onOpenSubagentSession}
                                onOpenWorkflowRun={onOpenWorkflowRun}
                                onOpenRooms={onOpenRooms}
                              />
                            ) : tab.type === "work-chat" ? (
                              <ServiceProvider services={services}>
                                <Suspense fallback={null}>
                                  <WorkChatView
                                    layout="pane"
                                    workspacePath={workspaceAbsPath}
                                    {...(workspaceIdentity ? { workspaceIdentity } : {})}
                                    onOpenTask={(taskWorkspacePath, taskId, taskWorkspaceIdentity) =>
                                      onOpenWorkChatTask?.(taskWorkspacePath, taskId, taskWorkspaceIdentity)
                                    }
                                    {...(onExpandWorkChat ? { onExpand: onExpandWorkChat } : {})}
                                  />
                                </Suspense>
                              </ServiceProvider>
                            ) : tab.type === "bash-output" ? (
                              <BackgroundBashOutputSidePane
                                tab={tab}
                                visible={isPaneVisible && isPaneSelected}
                                onOpenCodeViewer={onOpenCodeViewer}
                              />
                            ) : tab.type === "subagent-session" ? (
                              <SubagentSessionSidePane
                                tab={tab}
                                focused={isPaneVisible && isPaneSelected}
                                auxTabs={auxThreadTabs}
                                onSelectAuxTab={activatePaneTab}
                                onReturnToParentThread={handleReturnToParentThread}
                                onOpenBrowserUrl={onOpenBrowserUrl}
                                onOpenCodeViewer={onOpenCodeViewer}
                                onOpenFileLink={onOpenFileLink}
                                onOpenSubagentSession={onOpenSubagentSession}
                                onOpenBackgroundBash={onOpenBackgroundBash}
                              />
                            ) : tab.type === "subagent-directory" ? (
                              <SubagentDirectorySidePane
                                tab={tab}
                                onOpenSubagentSession={onOpenSubagentSession}
                              />
                            ) : tab.type === "selection-side-chat" ? (
                              <SelectionSideChatPane
                                tab={tab}
                                focused={isPaneVisible && isPaneSelected}
                                auxTabs={auxThreadTabs}
                                onSelectAuxTab={activatePaneTab}
                                onReturnToParentThread={handleReturnToParentThread}
                                onOpenBrowserUrl={onOpenBrowserUrl}
                                onOpenCodeViewer={onOpenCodeViewer}
                                onOpenFileLink={onOpenFileLink}
                                onUnavailable={closePaneTab}
                              />
                            ) : tab.type === "plan-detail" ? (
                              <PlanDetailSidePane
                                tab={tab}
                                onOpenBrowserUrl={onOpenBrowserUrl}
                                onOpenCodeViewer={onOpenCodeViewer}
                                onOpenFileLink={onOpenFileLink}
                              />
                            ) : tab.type === "workflow-run" ? (
                              <WorkflowRunSidePane
                                tab={tab}
                                {...(onOpenWorkflowActorSession === undefined
                                  ? {}
                                  : { onOpenWorkflowActorSession })}
                                {...(onOpenWorkflowArtifact === undefined
                                  ? {}
                                  : { onOpenWorkflowArtifact })}
                                {...(onOpenWorkflowRun === undefined ? {} : { onOpenWorkflowRun })}
                                {...(onOpenWorkflowWorkspace === undefined
                                  ? {}
                                  : { onOpenWorkflowWorkspace })}
                              />
                            ) : tab.type === "workflow-directory" ? (
                              // Type branch must be shortened first, reboot absence in**The Branch Inside**Processing: Take
                              // `&& onOpenWorkflowRun` The condition will give this tab The type remains behind
                              // inside the union of those branches ( browser The group took it to read residency).
                              onOpenWorkflowRun ? (
                                <WorkflowRunDirectorySidePane
                                  tab={tab}
                                  onOpenWorkflowRun={onOpenWorkflowRun}
                                />
                              ) : null
                            ) : tab.type === "workflow-actor-session" ? (
                              <WorkflowActorSessionSidePane
                                tab={tab}
                                focused={isPaneVisible && isPaneSelected}
                                onOpenBrowserUrl={onOpenBrowserUrl}
                                onOpenCodeViewer={onOpenCodeViewer}
                                onOpenFileLink={onOpenFileLink}
                              />
                            ) : tab.type === "workflow-workspace" ? (
                              <WorkflowWorkspaceSidePane
                                tab={tab}
                                focused={isPaneVisible && isPaneSelected}
                                onOpenCodeViewer={onOpenCodeViewer}
                              />
                            ) : tab.type === "workflow-artifact" ? (
                              // "Show in workspace" reuses the file tree reveal operation.
                              <WorkflowArtifactSidePane
                                tab={tab}
                                onOpenBrowserUrl={onOpenBrowserUrl}
                                {...(onRevealGitFileInTree === undefined
                                  ? {}
                                  : { onRevealFileInTree: onRevealGitFileInTree })}
                              />
                            ) : tab.type === "code-viewer" ? (
                              <PreviewPane
                                markdownSelectionTarget={{ sessionId: activeTaskId, workspaceKey }}
                                source={tab.source}
                                onClose={() => closePaneTab(tab.id)}
                                workspacePath={workspaceAbsPath}
                                onOpenBrowserUrl={onOpenBrowserUrl}
                                onOpenCodeViewer={onOpenCodeViewer}
                                hideDone={isCodeOnly}
                                // inactive/The narrow/resize In the code preview should not continue to
                                // @pierre/diffs The Thousand Shadow DOM Participate in the layout; here only cuts body, retain tab/source/file state.
                                renderHeavyContent={renderPreviewHeavyContent}
                              />
                            ) : tab.type === "git" ? (
                              <GitPane
                                taskId={activeTaskId}
                                workspacePath={workspaceAbsPath}
                                workspaceIdentity={workspaceIdentity}
                                workspaceRemoteSessionId={workspaceRemoteSessionId}
                                gitState={gitState}
                                isDesktop={isDesktop}
                                selectedSourceId={activeGitSourceId}
                                requestedCommit={requestedReviewCommit}
                                onCommitConsumed={onReviewCommitConsumed}
                                fileChangeFindActiveIndex={fileChangeFindActiveIndex}
                                fileChangeFindNavigationRequestId={
                                  fileChangeFindNavigationRequestId
                                }
                                fileChangeFindQuery={fileChangeFindQuery}
                                onFileChangeFindMatchCountChange={onFileChangeFindMatchCountChange}
                                onSelectSource={onSelectGitSource}
                                onClose={() => {
                                  sidePanePopouts.closeForTab(tab.id);
                                  onCloseGit();
                                }}
                                onRefresh={onRefreshGit}
                                onRevealFileInTree={onRevealGitFileInTree}
                                onOpenFileTab={(path) =>
                                  onOpenCodeViewer({
                                    type: "file",
                                    title: path.split("/").pop() ?? path,
                                    path,
                                    workspacePath: workspaceAbsPath,
                                    ...(workspaceIdentity ? { workspaceIdentity } : {}),
                                    ...(workspaceRemoteSessionId ? { workspaceRemoteSessionId } : {}),
                                  })
                                }
                                onOpenCodeViewer={onOpenCodeViewer}
                              />
                            ) : tab.type === "treemapping" ? (
                              <Suspense fallback={null}>
                                <TreemappingPane
                                  activeTaskId={activeTaskId}
                                  workspacePath={workspaceAbsPath}
                                  workspaceIdentity={workspaceIdentity}
                                  source={tab.source ?? { kind: "current" }}
                                />
                              </Suspense>
                            ) : tab.type === "whiteboard" ? (
                              <Suspense fallback={null}>
                                <WhiteboardPane
                                  workspacePath={workspaceAbsPath}
                                  workspaceIdentity={workspaceIdentity}
                                  remoteSessionId={workspaceRemoteSessionId}
                                  boardId={tab.boardId}
                                />
                              </Suspense>
                            ) : tab.type === "model-trajectory" ? (
                              <Suspense fallback={null}>
                                <ModelTrajectoryPane
                                  taskId={tab.taskId}
                                  title={tab.title}
                                  workspacePath={workspaceAbsPath}
                                  workspaceIdentity={workspaceIdentity}
                                  onClose={() => closePaneTab(tab.id)}
                                />
                              </Suspense>
                            ) : tab.type === "developer-tools" ? (
                              <ServiceProvider services={services}>
                                <Suspense fallback={null}>
                                  <DeveloperToolsPane
                                    workspacePath={workspaceAbsPath}
                                    workspaceIdentity={workspaceIdentity}
                                    taskId={activeTaskId}
                                    enabled={isPaneVisible && isPaneSelected}
                                  />
                                </Suspense>
                              </ServiceProvider>
                            ) : tab.type === "find-in-files" ? (
                              <FindInFilesPane
                                workspacePath={workspaceAbsPath}
                                {...(workspaceIdentity ? { workspaceIdentity } : {})}
                                {...(workspaceRemoteSessionId ? { workspaceRemoteSessionId } : {})}
                                onOpenFile={(path, line) =>
                                  onOpenCodeViewer({
                                    type: "file",
                                    title: path.split("/").pop() ?? path,
                                    path,
                                    openMode: "edit",
                                    line,
                                    lineRequestId: `${path}:${line}:${Date.now()}`,
                                    workspacePath: workspaceAbsPath,
                                    ...(workspaceIdentity ? { workspaceIdentity } : {}),
                                    ...(workspaceRemoteSessionId
                                      ? { workspaceRemoteSessionId }
                                      : {}),
                                  })
                                }
                              />
                            ) : tab.type === "specs" ? (
                              <Suspense fallback={null}>
                                <SpecsPane
                                  workspacePath={workspaceAbsPath}
                                  {...(workspaceIdentity ? { workspaceIdentity } : {})}
                                  {...(workspaceRemoteSessionId ? { workspaceRemoteSessionId } : {})}
                                  onOpenFile={(relativePath) => {
                                    // The code viewer opens a file by its full path; the Host lists root-relative paths.
                                    const path = `${workspaceAbsPath.replace(/[\\/]+$/u, "")}/${relativePath}`;
                                    return onOpenCodeViewer(
                                      {
                                        type: "file",
                                        title: relativePath.split("/").pop() ?? relativePath,
                                        path,
                                        openMode: "edit",
                                        workspacePath: workspaceAbsPath,
                                        ...(workspaceIdentity ? { workspaceIdentity } : {}),
                                        ...(workspaceRemoteSessionId
                                          ? { workspaceRemoteSessionId }
                                          : {}),
                                      },
                                      { preview: true },
                                    );
                                  }}
                                />
                              </Suspense>
                            ) : tab.type === "notes" ? (
                              <Suspense fallback={null}>
                                <NotesPane />
                              </Suspense>
                            ) : tab.type === "run-debug" ? (
                              <Suspense fallback={null}>
                                <RunDebugPane
                                workspacePath={workspaceAbsPath}
                                taskId={activeTaskId}
                                {...(onOpenTerminalAt && !isOfficeMode
                                  ? {
                                      onOpenTaskTerminal: (launch: {
                                        launchId: string;
                                        title: string;
                                      }) =>
                                        onOpenTerminalAt(workspaceAbsPath, {
                                          handoffId: launch.launchId,
                                          title: launch.title,
                                          region: "lower",
                                        }),
                                    }
                                  : {})}
                                {...(workspaceIdentity ? { workspaceIdentity } : {})}
                                {...(workspaceRemoteSessionId ? { workspaceRemoteSessionId } : {})}
                                onOpenFile={(path, line) =>
                                  onOpenCodeViewer({
                                    type: "file",
                                    title: path.split("/").pop() ?? path,
                                    path,
                                    openMode: "edit",
                                    line,
                                    lineRequestId: `${path}:${line}:${Date.now()}`,
                                    workspacePath: workspaceAbsPath,
                                    ...(workspaceIdentity ? { workspaceIdentity } : {}),
                                    ...(workspaceRemoteSessionId
                                      ? { workspaceRemoteSessionId }
                                      : {}),
                                  })
                                }
                              />
                              </Suspense>
                            ) : tab.type === "terminal" ? (
                              <SidePaneTerminalPane
                                services={services}
                                sessionId={tab.id}
                                {...(tab.handoffId ? { handoffId: tab.handoffId } : {})}
                                {...(tab.initialInput ? { initialInput: tab.initialInput } : {})}
                                {...(onTerminalInitialInputConsumed
                                  ? { onInitialInputConsumed: onTerminalInitialInputConsumed }
                                  : {})}
                                workspaceKey={workspaceKey}
                                cwd={tab.cwd ?? workspaceAbsPath}
                                isVisible={isPaneVisible && isPaneSelected}
                                onOpenBrowserUrl={onOpenBrowserUrl}
                              />
                            ) : tab.type === "artifact" ? (
                              <ArtifactSidePane
                                tab={tab}
                                isVisible={isPaneVisible && isPaneSelected}
                                onJumpToReviewLocation={(jumpTarget: ReviewAnchorJumpTarget) => {
                                  const normalized = normalizeDiffPath(jumpTarget.path);
                                  const prefersDiff =
                                    !isOfficeMode &&
                                    (jumpTarget.anchorKind === "diff" || jumpTarget.line === undefined);
                                  if (prefersDiff && gitState.datasets) {
                                    const orderedSources: GitChangeSourceId[] = [
                                      activeGitSourceId,
                                      "unstaged",
                                      "staged",
                                      "branch",
                                      "last-turn",
                                      "commit",
                                    ];
                                    const seen = new Set<GitChangeSourceId>();
                                    for (const sourceId of orderedSources) {
                                      if (seen.has(sourceId)) continue;
                                      seen.add(sourceId);
                                      const dataset = gitState.datasets[sourceId];
                                      if (!dataset) continue;
                                      const matched = dataset.sections
                                        .flatMap((section) => section.changes)
                                        .find(
                                          (item) =>
                                            item.path === jumpTarget.path ||
                                            normalizeDiffPath(item.workspaceRelativePath) === normalized ||
                                            normalizeDiffPath(item.repoRelativePath) === normalized ||
                                            normalizeDiffPath(item.path) === normalized,
                                        );
                                      if (matched) {
                                        if (sourceId !== activeGitSourceId) {
                                          onSelectGitSource(sourceId);
                                        }
                                        requestReviewDiffJump({
                                          workspaceKey: tab.workspaceKey,
                                          path: matched.path,
                                          ...(jumpTarget.line ? { line: jumpTarget.line } : {}),
                                          ...(jumpTarget.side ? { side: jumpTarget.side } : {}),
                                          ...(jumpTarget.commentId ? { commentId: jumpTarget.commentId } : {}),
                                        });
                                        openChanges();
                                        return;
                                      }
                                    }
                                  }
                                  const absPath = isAbsoluteFilePath(jumpTarget.path)
                                    ? jumpTarget.path
                                    : joinFilePath(tab.workspacePath, jumpTarget.path);
                                  onOpenCodeViewer(
                                    buildDiffLineTabSource({
                                      path: absPath,
                                      relativePath: jumpTarget.path,
                                      line: jumpTarget.line ?? 1,
                                      workspacePath: tab.workspacePath,
                                      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
                                      ...(tab.remoteSessionId
                                        ? { workspaceRemoteSessionId: tab.remoteSessionId }
                                        : {}),
                                    }),
                                  );
                                }}
                              />
                            ) : (
                              <HumanBrowserView
                                screenshotSurfaceRequest={humanSurfaceRequest}
                                browserKey={tab.id}
                                agentOpened={tab.agentOpened}
                                deferEmptyGuest
                                takeoverStrip={
                                  <TakeoverBrowserStrip
                                    workspaceKey={workspaceKey}
                                    workspacePath={workspaceAbsPath}
                                    sessionId={tab.ownerTaskId ?? sidePaneOwnerId ?? undefined}
                                  />
                                }
                                isResidencyRestore={tab.residency === "restoring"}
                                // In a split the browser may be shown while the other region holds the active tab.
                                isVisible={
                                  isVisible && (isBrowserOpen || isSplit) && isTabShown(tab.id)
                                }
                                isSelected={isTabShown(tab.id)}
                                isCurrentTask={tab.ownerTaskId === sidePaneOwnerId}
                                // restoring Not to be submitted document of bootstrap URL,
                                // by main Exclusive pageState/URL Restore the affairs.
                                initialUrl={
                                  tab.residency === "restoring"
                                    ? undefined
                                    : (browserRestoreUrls[tab.id] ?? tab.initialUrl)
                                }
                                faviconUrl={tab.faviconUrl}
                                // The tab keeps the profile Main chose at creation (specs/browser-use.md);
                                // a temporary session's partition is never replaced by the shared one.
                                partition={tab.partition}
                                onEndTemporarySession={onEndTemporarySession}
                                workspacePath={workspaceAbsPath}
                                workspaceIdentity={workspaceIdentity}
                                remoteSessionId={tab.remoteSessionId ?? workspaceRemoteSessionId}
                                residencyGeneration={tab.residencyGeneration}
                                sessionId={tab.ownerTaskId ?? "unscoped"}
                                onUrlChange={(url) => onBrowserUrlChange(tab.id, url)}
                                onPageMetadataChange={(metadata) =>
                                  onBrowserPageMetadataChange(tab.id, metadata)
                                }
                                navigationRequest={
                                  browserNavigationRequest?.targetTabId === tab.id
                                    ? {
                                        id: browserNavigationRequest.id,
                                        url: browserNavigationRequest.url,
                                      }
                                    : null
                                }
                                onNavigationRequestHandled={onBrowserNavigationRequestHandled}
                              />
                            )}
                          </SidePanePopoutPortal>
                        </TabsContent>
                      );
                    })}
                    {isSplit && !isToolsLandingOpen ? (
                      <>
                        {geometry.dividers.map((divider) => (
                          <SidePaneGroupDivider
                            key={divider.id}
                            geometry={divider}
                            containerRef={regionContainerRef}
                            onPreview={setRatioPreview}
                            onCommit={(id, ratio) => {
                              if (
                                explicitSplit &&
                                sidePaneState?.regionSplit?.root &&
                                onResizeRegionSplit
                              )
                                onResizeRegionSplit(id, ratio);
                              else setStoredLowerRatio(1 - ratio);
                            }}
                          />
                        ))}
                        {groups.map((group, index) => (
                          <Tabs
                            key={group.region}
                            value={group.activeTabId}
                            onValueChange={activatePaneTab}
                            className="contents"
                          >
                            <SidePaneGroupBar
                              region={group.region}
                              index={index}
                              style={sidePaneGroupBarStyle(geometry.groups.get(group.region)!)}
                              focused={focusedRegion === group.region}
                              canSplit={groups.length < 4}
                              closeTitle={joinGroupTitle(
                                groups.map((candidate) =>
                                  candidate.tabs.map((groupTab) => getSidePaneTabTitle(groupTab, intl.formatMessage)),
                                ),
                                index,
                              )}
                              onFocus={onFocusRegion}
                              onSplit={onSplitRegion}
                              onClose={
                                onCloseRegion ??
                                (group.region === "lower"
                                  ? () => onCloseLowerRegion?.()
                                  : undefined)
                              }
                            >
                              <SidePaneRegionDropArea
                                region={group.region}
                                className="flex h-full min-w-0 flex-1 items-center"
                              >
                                <TabsList
                                  aria-label={`Group ${index + 1} tabs`}
                                  aria-orientation="horizontal"
                                  className="flex !h-full min-w-full justify-start gap-1 rounded-none bg-transparent p-0"
                                >
                                  <SortableContext
                                    items={group.tabs.map((tab) => tab.id)}
                                    strategy={horizontalListSortingStrategy}
                                  >
                                    {group.tabs.map((tab) =>
                                      renderTabTrigger(
                                        tab,
                                        group.region,
                                        group.tabs,
                                        group.activeTabId,
                                      ),
                                    )}
                                  </SortableContext>
                                </TabsList>
                              </SidePaneRegionDropArea>
                            </SidePaneGroupBar>
                          </Tabs>
                        ))}
                      </>
                    ) : draggingTabId && onMoveTab && upperTabs.length > 1 ? (
                      <SidePaneRegionDropArea
                        region="lower"
                        className="absolute inset-x-2 bottom-2 z-40 flex h-1/2 items-center justify-center rounded-lg border border-dashed border-border bg-background/85 text-ui-sm text-foreground-subtle data-[over]:border-ring data-[over]:text-foreground"
                      >
                        {intl.formatMessage({ id: "sidePane.region.dropBelow" })}
                      </SidePaneRegionDropArea>
                    ) : null}
                  </div>
                </Tabs>
                <DragOverlay dropAnimation={null}>
                  {draggingTab ? (
                    <SidePaneTabDragOverlay
                      tab={draggingTab}
                      title={getSidePaneTabTitle(draggingTab, intl.formatMessage)}
                      diffBadgeLabel={intl.formatMessage({
                        id: "diff.title",
                      })}
                    />
                  ) : null}
                </DragOverlay>
              </DndContext>
            </div>
          </div>
        ) : hasRenderedSidePane ? (
          unsplitEmptyState
        ) : null}
      </ScopedErrorBoundary>
      {railClusters.length > 0 ? (
        <SidePaneEdgeRail
          clusters={railClusters}
          tabsById={new Map(visibleTabs.map((railTab) => [railTab.id, railTab]))}
          dock={dock}
          onActivate={activatePaneTab}
          onFold={foldRailGroup}
          {...(onSplitRegion && onMoveTab && groups.length < 4 ? { onCreatePane: createRailPane } : {})}
        />
      ) : null}
    </div>
  );

  if (!panelLayout.useResizablePanel) {
    return (
      <>
        {/* Route: the panel is not available ResizablePanelGroup When the layout is on the bottom,
            Continued rendering ResizablePanel It will allow the outside auto The width of the subgrade 100% The width link is analyzed 0px,
            diff / preview The content will be loaded but not visible; here it is replaced with the normal full-tolerant container. */}
        <div
          ref={panelElementRef}
          data-focus-area="panel"
          aria-hidden={!isVisible}
          className={cn(
            "h-full w-full min-w-0 border-border bg-background",
            fadeVisibility ? "transition-opacity duration-200 ease-out" : "transition-none",
            dock === "left" ? "border-r" : "border-l",
            isVisible || isScreenshotSurfaceActive
              ? "opacity-100"
              : "pointer-events-none opacity-0",
          )}
        >
          {panelContent}
        </div>
      </>
    );
  }

  // The handle sits between the pane and the conversation, on whichever side the pane is docked.
  const resizeHandle = isVisible ? (
    <ResizableHandle
      data-workspace-side-pane-resize-handle="true"
      className={cn(
        // 1px opaque hairline at rest so the backdrop never bleeds through a gap, with a comfortable hit zone.
        "aria-[orientation=vertical]:w-px aria-[orientation=vertical]:translate-x-0 aria-[orientation=vertical]:my-0 aria-[orientation=vertical]:h-full bg-border",
        "hover:bg-border data-[separator=hover]:bg-border data-[separator=active]:bg-border focus-visible:bg-border",
        "aria-[orientation=vertical]:[mask-image:none] aria-[orientation=vertical]:[-webkit-mask-image:none]",
        "before:absolute before:inset-y-0 before:-inset-x-1.5 before:content-['']",
        "after:pointer-events-none after:absolute after:rounded-full after:bg-foreground-subtlest/50 after:opacity-0 after:transition-opacity after:content-[''] after:inset-y-[var(--workspace-panel-radius,var(--radius-xl))] after:w-0.5",
        "hover:after:opacity-100 data-[separator=hover]:after:opacity-100 data-[separator=active]:after:opacity-100 focus-visible:after:opacity-100",
      )}
    />
  ) : null;
  return (
    <>
      <ResizablePanel
        id="browser"
        panelRef={panelRef}
        elementRef={panelElementRef}
        defaultSize={panelLayout.defaultSize}
        minSize={panelLayout.minSize}
        maxSize={panelLayout.maxSize}
        collapsedSize={panelLayout.collapsedSize}
        // On the right side of the panel, the permanent statement is collapsible At the time, the throw to the minimum width will be determined by the library as collapse.
        // Here the switch to only allowing climbing when the display is closed, avoiding the automatic collection of the panel when the user just wants to pull to the minimum width.
        collapsible={isDragCollapsible}
        // preview/side pane Not at the time ResizableHandle, But the book will be revealed collapsed panel The border trace area.
        // Disable the panel after taking resize target, Avoid users from dragging the panel from the right edge of the visible switch.
        disabled={isResizeDisabled}
        className={cn(
          "!overflow-hidden",
          fadeVisibility ? "transition-opacity duration-200 ease-out" : "transition-none",
          // During the screenshot panel still keep opacity=1, avoid opacity=0 let Chromium discard guest
          // compositor surface; actual browser surface already fixed Low transparency synthesis layer inside the window, does not show up tab The bar.
          isVisible || isScreenshotSurfaceActive ? "opacity-100" : "pointer-events-none opacity-0",
        )}
      >
        <div
          className="flex h-full min-h-0 flex-col"
          aria-hidden={!isVisible || undefined}
          inert={!isVisible || undefined}
        >
          <ReviewFlagContext.Provider value={reviewFlagScope}>{panelContent}</ReviewFlagContext.Provider>
        </div>
      </ResizablePanel>
      {resizeHandle}
    </>
  );
}
