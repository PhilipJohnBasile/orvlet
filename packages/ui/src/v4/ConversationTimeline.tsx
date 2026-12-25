/* oxlint-disable eslint(max-lines) -- ConversationTimeline concentrates on virtual scrolling, scroll reset, loadOlder and find highlight coordination; splitting it up would require passing the same scroll state across files. */
import { TaskRowsProvider } from "@/number-trace/TurnRowsContext.js";
import { AnswerCardRevisionContext, useAnswerCardRevisions } from "@/v4/answerCardRevisions.js";
import { InteractiveAnswerStateProvider } from "@/visualization/InteractiveAnswerState.js";
import { ConversationToolOutputRecording } from "@/v4/ConversationToolOutputRecording.js";
import { toolRecordingScope } from "@/terminal/toolRecordingScope.js";
import type { ConversationRetryHandler } from "@/v4/regenerateTurn.js";
import {
  Component,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDownIcon } from "lucide-react";
import { useChatReadingStore } from "@/store/chatReadingStore.js";
import { easeStep, streamingStepDelta } from "@/v4/streamingWindowStep.js";
import { useChatReadingStyle } from "@/v4/useChatReadingStyle.js";
import { ActivityBreadcrumbBar, useActivityBreadcrumb } from "@/v4/useActivityBreadcrumb.js";
import { TID_V4_TIMELINE, TID_V4_TIMELINE_BOTTOM } from "@orvlet/shared";
import type {
  ApiRetryState,
  AttachmentRef,
  CommandAck,
  ConversationRow,
  ConversationRowTarget,
  QueueItem,
  SessionPhase,
} from "@orvlet/shared/orvlet-protocol-v4";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { SharedTooltipProvider } from "@/components/ui/shared-tooltip.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import {
  PROMPT_JUMP_EVENT,
  resolvePromptJumpTarget,
  type PromptJumpDetail,
} from "@/lib/taskQuickActionEvents.js";
import { ConversationTurnGroup } from "@/v4/ConversationTurnGroup.js";
import { computeLaterTurns, reuseLaterTurns, type ConversationLaterTurns } from "@/v4/editScope.js";
import type { EditUserQueryOptions } from "@/v4/ConversationRowView.js";
import { resolveLatestForkTarget } from "@/lib/taskQuickActionEvents.js";
import { ConversationPendingGuideList } from "@/v4/ConversationPendingGuideList.js";
import { McpBridgeVerbatimMessages } from "@/mcp-bridge/McpBridgeVerbatimMessages.js";
import type { AssistantFeedbackHandler } from "@/v4/ConversationRowView.js";
import { ConversationTurnNavigator } from "@/v4/ConversationTurnNavigator.js";
import { ChapterRail } from "@/v4/ChapterRail.js";
import { ConversationTurnMinimap } from "@/v4/ConversationTurnMinimap.js";
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";
import { splitConversationTimelineLiveTail } from "@/v4/conversationTimelineLiveTail.js";
import {
  getConversationContentWidthClassName,
  getConversationStatusPanelOffsetClassName,
} from "@/v4/conversationLayout.js";
import {
  type ConversationTurnRenderUnit,
} from "@/v4/conversationTurnRenderUnits.js";
import { createConversationTurnRenderUnitsPartitionBuilder } from "@/v4/conversationTurnRenderUnitsCache.js";
import { getThreadRenderUnitIndex, type ThreadRenderUnitIndex } from "@/v4/threadRowIndex.js";
import {
  resolveConversationTurnNavigatorActiveQueryRowId,
  resolveConversationTurnNavigatorHydrationRetryDelayMs,
  shouldHydrateConversationTurnNavigatorDirectory,
  type ConversationTurnNavigatorHydrationResult,
  type ConversationTurnNavigatorQueryPosition,
  type ConversationTurnNavigatorVirtualItem,
} from "@/v4/conversationTurnNavigatorHelpers.js";
import {
  DEFAULT_ROW_HEIGHT_ESTIMATE_PX,
  TimelineRowHeightCache,
} from "@/v4/timelineRowHeightCache.js";
import {
  readChatSessionScrollMemoryState,
  resolveChatSessionScrollRestoreTop,
  saveChatSessionScrollMemoryState,
  type ChatSessionScrollMemoryState,
} from "@/lib/chatSessionScrollMemory.js";
import type {
  ChatSearchResultHighlightRequest,
  ConversationFindMatchState,
} from "@/v4/legacyChatViewTypes.js";
import {
  anchorActionAfterContentChange,
  historyPrefetchTriggerPx,
  initialFollowing,
  isAtBottom,
  prependScrollAdjustment,
  prependVirtualAnchorAdjustment,
  preserveReadingPosition,
  reconcileFollowingForContentAnchor,
  resolveFollowingAfterScroll,
  shouldAdjustVirtualizerForItemSizeChange,
  shouldShowBackToBottom,
  shouldTriggerLoadOlder,
  timelineKeyboardScrollIntent,
  timelineTouchScrollIntent,
  timelineWheelScrollIntent,
  type PrependVirtualAnchor,
  type TimelineUserScrollIntent,
} from "@/v4/timelineScrollAnchor.js";
import { installInlineApprovalClearance } from "@/v4/inlineApprovalClearance.js";
import { useConversationTimelineFind } from "@/v4/useConversationTimelineFind.js";
import { ConversationSelectionTooltip } from "@/v4/ConversationSelectionTooltip.js";
import type { ConversationSelectionReference } from "@/lib/conversationSelectionReference.js";

// memo: The component parameter `pendingGuides = []` creates a new reference on every call
// Allows rendering of untransmitted props to bypass a stable reference boundary; a shared read-only empty array keeps the default constant.
const EMPTY_PENDING_GUIDES: readonly QueueItem[] = [];

const ROW_OVERSCAN = 8;
const RUNNING_WORK_DURATION_TICK_MS = 1000;
const COMPOSER_MESSAGE_MASK_FADE_PX = 24;
const COMPOSER_MESSAGE_MASK_TRANSPARENT_HEIGHT_PX = 96;
const USER_SCROLL_INTENT_TTL_MS = 1200;
const LAYOUT_SCROLL_GUARD_MS = 250;
const CONTENT_WIDTH_RESIZE_SETTLE_MS = 120;
const WINDOW_STEP_DURATION_MS = 180;
const SCROLL_MEMORY_RESTORE_TOLERANCE_PX = 1;

function scheduleMicrotask(callback: () => void): void {
  // Some WebView/minimal DOM environments do not run window.queueMicrotask; capability should be checked.
  // Inject and retain a Promise microtask on globalThis to avoid scrolling being interrupted directly in the commit phase.
  if (typeof globalThis.queueMicrotask === "function") {
    globalThis.queueMicrotask(callback);
    return;
  }
  void Promise.resolve().then(callback);
}

function isEditableScrollTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT"
  );
}

// v4 Timeline rewrite: scroll controls now make the accessible name match visible text, departing from the old version.
// The circular underline style; this focuses on rendering the icon button to avoid the two positioning branches producing visual differences again.
function ConversationBackToBottomButton({
  className,
  label,
  onClick,
}: {
  className: string;
  label: string;
  onClick: () => void;
}) {
  return (
    <Button
      aria-label={label}
      title={label}
      type="button"
      size="icon"
      variant="outline"
      className={cn("rounded-full bg-card hover:bg-card-selected", className)}
      data-testid={TID_V4_TIMELINE_BOTTOM}
      onClick={() =>
        (onClick)()
      }
    >
      <ArrowDownIcon className="size-4" />
    </Button>
  );
}

interface ConversationScrollMemoryScopeSnapshot {
  key: string;
  state: ChatSessionScrollMemoryState;
}

type PendingScrollMemoryRestoreWait = "rows" | "content";

interface PendingScrollMemoryRestore extends ConversationScrollMemoryScopeSnapshot {
  rowWindowKey: string;
  waitFor: PendingScrollMemoryRestoreWait;
}

function resolvePendingScrollMemoryRestoreWait(
  state: ChatSessionScrollMemoryState | null,
  element: Pick<HTMLElement, "clientHeight" | "scrollHeight"> | null,
  hasRows: boolean,
): PendingScrollMemoryRestoreWait | null {
  if (!state || state.wasPinnedToBottom !== false) return null;
  if (!hasRows || !element) return "rows";

  const restoredTop = resolveChatSessionScrollRestoreTop(state, element);
  return restoredTop + SCROLL_MEMORY_RESTORE_TOLERANCE_PX < state.scrollTop ? "content" : null;
}

function canReleasePendingScrollMemoryRestore(
  pendingRestore: PendingScrollMemoryRestore,
  element: Pick<HTMLElement, "clientHeight" | "scrollHeight"> | null,
  rowCount: number,
  hasOlderRows: boolean,
  rowWindowKey: string,
): boolean {
  if (!element) return false;
  if (pendingRestore.waitFor === "rows" && rowCount === 0) return false;
  const restoredTop = resolveChatSessionScrollRestoreTop(pendingRestore.state, element);
  const targetIsRepresentable =
    restoredTop + SCROLL_MEMORY_RESTORE_TOLERANCE_PX >= pendingRestore.state.scrollTop;
  if (targetIsRepresentable || element.scrollHeight >= pendingRestore.state.scrollHeight) {
    return true;
  }
  // The newly loaded first rows may still be a clipped window; as long as earlier history can be drawn, keep the original.
  // Restore the intent; avoid the temporary clamp after the final scrollTop read.
  return rowCount > 0 && !hasOlderRows && pendingRestore.rowWindowKey !== rowWindowKey;
}

interface ConversationScrollMemoryScopeCaptureProps {
  scopeKey: string | null;
  capture: (previousKey: string | null) => ConversationScrollMemoryScopeSnapshot | null;
  commit: (snapshot: ConversationScrollMemoryScopeSnapshot | null) => void;
}

/** React's pre-mutation snapshot: scope cleanup timing when normal layout effects have already seen a new DOM. */
class ConversationScrollMemoryScopeCapture extends Component<
  ConversationScrollMemoryScopeCaptureProps,
  unknown,
  ConversationScrollMemoryScopeSnapshot | null
> {
  getSnapshotBeforeUpdate(
    previousProps: ConversationScrollMemoryScopeCaptureProps,
  ): ConversationScrollMemoryScopeSnapshot | null {
    if (previousProps.scopeKey === this.props.scopeKey) return null;
    return this.props.capture(previousProps.scopeKey);
  }

  componentDidUpdate(
    _previousProps: ConversationScrollMemoryScopeCaptureProps,
    _previousState: unknown,
    snapshot: ConversationScrollMemoryScopeSnapshot | null,
  ): void {
    this.props.commit(snapshot);
  }

  render(): null {
    return null;
  }
}

/** tanstack's default measurement is redirected: prioritize ResizeObserver entries (it does not trigger synchronous layout). */
function measureRowHeight(element: Element, entry: ResizeObserverEntry | undefined): number {
  const boxSize = entry?.borderBoxSize?.[0];
  if (boxSize) {
    return Math.round(boxSize.blockSize);
  }
  return Math.round(element.getBoundingClientRect().height);
}

function getUnitHeightCacheKey(unit: ConversationTurnRenderUnit | undefined): string | undefined {
  return unit?.key;
}

interface ConversationTimelineProps {
  rows: readonly ConversationRow[];
  /** Unfiltered leased rows; presentation filters never stop a recording. */
  recordingRows?: readonly ConversationRow[];
  /** CLI authority queue injects guidance at the current model-step; only change the renderer to fall back. */
  pendingGuides?: readonly QueueItem[];
  /** Runtime memory state, only given to the current live turn; do not enter the historical virtual list. */
  apiRetry?: ApiRetryState | null;
  /** The full row count (rows.totalCount; after the window is closed, rows.length), only for scroll line estimates/diagnostics. */
  totalCount: number;
  /**
   * Session identity key (sessionId ?? "draft"). When switching,
   * reinitialize the scroll position and height measurement cache — rowId
   * values can repeat across sessions; the height cache must not mix
   * identifiers across sessions.
   */
  sessionKey: string;
  /** renderer-local rolling the memory key; draft for null, Not involved in storage or recovery. */
  scrollMemoryKey?: string | null;
  /** Rendering up the text ( theme/codePreviewSettings/workspacePath); The host guarantees the reference stability. */
  rowContext: ConversationRowRenderContext;
  onFork?: (target: ConversationRowTarget) => void;
  onRetry?: ConversationRetryHandler;
  onFeedbackChange?: AssistantFeedbackHandler;
  onTeachDotFeedback?: (text: string) => Promise<void>;
  dotProfileId?: string;
  onEdit?: (
    target: ConversationRowTarget,
    newText: string,
    attachments?: readonly AttachmentRef[],
    workspaceMode?: "preserve" | "rewind",
    options?: EditUserQueryOptions,
  ) => Promise<CommandAck | boolean | void> | CommandAck | boolean | void;
  /** More early history of the Cora (First Window) > The full first line). */
  canLoadOlder?: boolean;
  /** loadOlder On the way, the re-induction is suppressed. */
  loadingOlder?: boolean;
  /** Take the history of the window earlier (automatic pre-setting when it is close to the top). */
  onLoadOlder?: () => Promise<void> | void;
  /** The widscreen problem directory is last charged to complete the entire history of the current effective branch. */
  onLoadAllOlder?: () => Promise<ConversationTurnNavigatorHydrationResult>;
  /**
   * The problem navigation directory failure generation ( store turnNavigatorDirectoryRevision).
   * real-user query Additional terminals must fail to detect weight; components hydration key
   * Add this revision, Avoid the same logEpoch Permanent interruption within.
   */
  turnNavigatorDirectoryRevision?: number;
  /** with the old ChatView to match: composer dock It is the same rolling eye, sticky to the bottom of the container. */
  bottomDock?: ReactNode;
  /** rows Optional content for free time; Official empty session A message of greeting and greeting. */
  emptyState?: ReactNode;
  /**
   * Permanent contents in scroll container above message layer (shared imported read-only block) + The division line).
   *
   * It must be made in the container rather than in a fixed horizon, so that it can roll along with real-time dialogue; rows and to the time of time,
   * So it falls emptyState Outside the branch.
   */
  headerSlot?: ReactNode;
  /** Proposal by Jean emptyState with the same bottomDock As a whole, not to be hanging composer. */
  centerEmptyStateWithDock?: boolean;
  /** Split drafts omit the decorative welcome and reserve their pane height for the composer. */
  compactEmptyStateWithDock?: boolean;
  /** the layout pattern of the right-side state panel to the message column; auto by conversation container query The judgment. */
  summaryPanelLayout?: "none" | "auto" | "inline";
  conversationFindQuery?: string;
  conversationFindActiveIndex?: number;
  conversationFindNavigationRequestId?: number;
  onConversationFindMatchStateChange?: (state: ConversationFindMatchState) => void;
  searchResultHighlightRequest?: ChatSearchResultHighlightRequest | null;
  onSearchResultHighlightDone?: (requestId: number) => void;
  sessionPhase?: SessionPhase;
  /** The host can call a one-time "roll down" movement; it does not hold conversation or cross-renderer state. */
  scrollToBottomActionRef?: { current: (() => void) | null };
  /** The host can call one-time query Location movement; not changing the sharing panel view. */
  scrollToQueryActionRef?: {
    current: ((target: { unitIndex: number; rowId: number }) => void) | null;
  };
  selectionActions?: {
    enabled: boolean;
    sideActionDisabled?: boolean;
    onAddToCurrentTask: (reference: ConversationSelectionReference) => void;
    onQuoteInReply?: (reference: ConversationSelectionReference, quoteMarkdown?: string) => void;
    /** Row 2675: append a translation request for the selection to this task's composer. */
    onTranslate?: (reference: ConversationSelectionReference) => void;
    onCite?: (reference: ConversationSelectionReference) => void;
    onAskInSideChat: (reference: ConversationSelectionReference) => void;
  };
  /** When the selection process exists, the left side rail by sharing panels or reopen The button is exclusive. */
  hideTurnNavigator?: boolean;
}

/**
 * Virtualized scrolled timeline: dynamic height (ResizeObserver-driven
 * remeasure) + fixed bottom + "back to bottom" scroll position/follow/high
 * cache all live in component instance state — multiple panes (same
 * session or separate sessions) are independent and do not interfere with
 * each other; data subscription sharing is handled by leasing
 * sessionDataLayer.
 *
 * React performance: row heights change frequently (free delta); all routing-related refs read the latest value
 * stable references; follow status lives in a ref (every swing change does not trigger a render); only "back to bottom" visibility is state.
 */
function ConversationTimelineImpl({
  rows,
  recordingRows,
  pendingGuides = EMPTY_PENDING_GUIDES,
  apiRetry = null,
  totalCount,
  sessionKey,
  scrollMemoryKey = null,
  rowContext,
  onFork,
  onRetry,
  onFeedbackChange,
  onTeachDotFeedback,
  dotProfileId,
  onEdit,
  canLoadOlder = false,
  loadingOlder = false,
  onLoadOlder,
  onLoadAllOlder,
  turnNavigatorDirectoryRevision = 0,
  bottomDock,
  emptyState,
  headerSlot,
  centerEmptyStateWithDock = false,
  compactEmptyStateWithDock = false,
  summaryPanelLayout = "none",
  conversationFindQuery = "",
  conversationFindActiveIndex = -1,
  conversationFindNavigationRequestId = 0,
  onConversationFindMatchStateChange,
  searchResultHighlightRequest,
  onSearchResultHighlightDone,
  sessionPhase,
  scrollToBottomActionRef,
  scrollToQueryActionRef,
  selectionActions,
  hideTurnNavigator = false,
}: ConversationTimelineProps) {
  const { intl } = useOrvletIntl();
  const scrollRef = useRef<HTMLDivElement>(null);
  const headerSlotRef = useRef<HTMLDivElement>(null);
  // headerSlot A high degree of participation in the virtual window exchange ( scrollMargin), The content and width changes must be followed in real time
  // Otherwise, the virtual line will be misplaced as a whole after the read-only block load is completed or the window is wide.
  //
  // Dependency must be “Does there be?” slot"rather than headerSlot The latter is ReactNode, The host is the internal JSX,
  // Each rendering is a new object, and it will ResizeObserver Replacement during the flow output.
  const hasHeaderSlot = Boolean(headerSlot);
  const [headerSlotHeight, setHeaderSlotHeight] = useState(0);
  useEffect(() => {
    const element = headerSlotRef.current;
    if (!element) {
      setHeaderSlotHeight(0);
      return;
    }
    const sync = () => {
      const next = element.getBoundingClientRect().height;
      setHeaderSlotHeight((current) => (Math.abs(current - next) < 0.5 ? current : next));
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasHeaderSlot]);
  useChatReadingStyle();
  const newestFirst = useChatReadingStore((state) => state.reading.messageOrder === "newest-first");
  const newestFirstRef = useRef(newestFirst);
  newestFirstRef.current = newestFirst;
  const activityBreadcrumb = useActivityBreadcrumb(scrollRef);
  const [liveNowMs, setLiveNowMs] = useState(() => Date.now());
  // Keeps finished turns' units (and so their memoized rows) across clock ticks and streaming deltas.
  // The projection store advances the rows partition per delta frame, so history units are reused by
  // reference without scanning history rows (specs/streaming-window-step.md, row 3315).
  const [buildRenderUnits] = useState(createConversationTurnRenderUnitsPartitionBuilder);
  const renderUnitsResult = useMemo(
    () =>
      buildRenderUnits(rows, {
        nowMs: liveNowMs,
        sessionPhase,
      }),
    [buildRenderUnits, liveNowMs, rows, sessionPhase],
  );
  const renderUnits = renderUnitsResult.units;
  const renderUnitsHistory = renderUnitsResult.history;
  const renderUnitsTail = renderUnitsResult.tail;
  const renderUnitsPartition = useMemo(
    () => ({ history: renderUnitsHistory, tail: renderUnitsTail }),
    [renderUnitsHistory, renderUnitsTail],
  );
  // What editing each turn's prompt would also remove (specs/conversation-actions.md).
  const previousLaterTurnsRef = useRef<Map<string, ConversationLaterTurns> | undefined>(undefined);
  const laterTurnsByTurnId = useMemo(() => {
    const next = reuseLaterTurns(
      previousLaterTurnsRef.current,
      computeLaterTurns(renderUnits, resolveLatestForkTarget(rows) !== null),
    );
    previousLaterTurnsRef.current = next;
    return next;
  }, [renderUnits, rows]);
  const { virtualizedUnits, liveUnit, liveUnitIndex } = useMemo(
    () => splitConversationTimelineLiveTail(renderUnits),
    [renderUnits],
  );
  const hasRunningUnit = useMemo(() => renderUnits.some((unit) => unit.isRunning), [renderUnits]);
  const previousRenderUnitIndexRef = useRef<ThreadRenderUnitIndex | null>(null);
  const renderUnitIndex = useMemo(() => {
    const next = getThreadRenderUnitIndex(renderUnits, previousRenderUnitIndexRef.current);
    previousRenderUnitIndexRef.current = next;
    return next;
  }, [renderUnits]);
  const turnNavigatorQueryRowIds = renderUnitIndex.promptQueryRowIds;
  const turnNavigatorQueryRowIdsRef = useRef(turnNavigatorQueryRowIds);
  turnNavigatorQueryRowIdsRef.current = turnNavigatorQueryRowIds;
  const centeredEmptyLayout = centerEmptyStateWithDock && renderUnits.length === 0;
  const responsiveCenteredEmptyLayout = centeredEmptyLayout && !compactEmptyStateWithDock;
  // High frequency value ref For stable reversal readings (not into the dependent number group).
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const answerCardRevisions = useAnswerCardRevisions(recordingRows ?? rows);
  const unitsRef = useRef(renderUnits);
  unitsRef.current = renderUnits;
  const virtualizedUnitsRef = useRef(virtualizedUnits);
  virtualizedUnitsRef.current = virtualizedUnits;
  const liveTailRef = useRef<HTMLDivElement>(null);
  const messageLayerRef = useRef<HTMLDivElement>(null);
  const virtualHistoryRef = useRef<HTMLDivElement>(null);
  const stableContentWidthRef = useRef<number | null>(null);
  const contentWidthResizeActiveRef = useRef(false);
  const contentWidthResizeSettleTimerRef = useRef<number | null>(null);
  const isContentWidthChanging = useCallback(() => {
    const currentContentWidth = virtualHistoryRef.current?.clientWidth ?? null;
    const stableContentWidth = stableContentWidthRef.current;
    return (
      contentWidthResizeActiveRef.current ||
      (currentContentWidth !== null &&
        stableContentWidth !== null &&
        currentContentWidth !== stableContentWidth)
    );
  }, []);
  // loadOlder Related Value ref Read and keep handleScroll Stability of reference.
  const loadOlderRef = useRef({ canLoadOlder, loadingOlder, onLoadOlder });
  loadOlderRef.current = { canLoadOlder, loadingOlder, onLoadOlder };
  const followingRef = useRef(initialFollowing());
  useEffect(() => {
    const scroller = scrollRef.current;
    if (scroller) return preserveReadingPosition(scroller, () => !followingRef.current);
  }, [sessionKey]);
  const programmaticScrollFrameRef = useRef<number | null>(null);
  const userScrollIntentRef = useRef<{
    intent: TimelineUserScrollIntent;
    observedAt: number;
  }>({ intent: "none", observedAt: 0 });
  const touchClientYRef = useRef<number | null>(null);
  const scrollbarPointerIdRef = useRef<number | null>(null);
  const layoutScrollGuardUntilRef = useRef(0);
  const userAdjustedScrollSinceRestoreRef = useRef(false);
  const suppressVirtualizerAdjustmentDuringRestoreRef = useRef(false);
  const latestScrollMemoryStateRef = useRef<{
    key: string;
    state: ChatSessionScrollMemoryState;
  } | null>(null);
  const pendingDetachedScrollRestoreRef = useRef<PendingScrollMemoryRestore | null>(null);
  // The component "accounts" scrollTop — scroll event reading value or
  // component itself programming in the bottom/prepend; after the re-read
  // value effect takes it to the account, unobserved rolling (the rolling
  // has happened, scroll event not sent) prevents stale following=true
  // from taking the user/turn test to the bottom.
  const lastObservedScrollTopRef = useRef(0);
  // prepend The Basic Line (The First Line) commit The first/View the effect on the account below.
  const prependAnchorRef = useRef<{
    firstRowId: number | null;
    totalSize: number;
  }>({ firstRowId: null, totalSize: 0 });
  const pendingPrependVirtualAnchorRef = useRef<PrependVirtualAnchor | null>(null);
  const heightCacheRef = useRef<TimelineRowHeightCache | null>(null);
  if (heightCacheRef.current === null) {
    heightCacheRef.current = new TimelineRowHeightCache();
  }
  const [backToBottomVisible, setBackToBottomVisible] = useState(false);
  const [turnNavigatorViewport, setTurnNavigatorViewport] = useState({
    scrollOffsetPx: 0,
    viewportHeightPx: 0,
    activeQueryRowId: undefined as number | undefined,
  });
  const [turnNavigatorContainerWidthPx, setTurnNavigatorContainerWidthPx] = useState(0);
  const turnNavigatorJumpFrameRef = useRef<number | null>(null);
  const turnNavigatorHydrationAttemptRef = useRef<{
    attemptCount: number;
    key: string | null;
    retryTimer: number | null;
    status: "idle" | "in-flight" | "waiting" | "terminal";
  }>({ attemptCount: 0, key: null, retryTimer: null, status: "idle" });
  const [turnNavigatorHydrationRetryRevision, setTurnNavigatorHydrationRetryRevision] = useState(0);
  const timelineRootRef = useRef<HTMLDivElement>(null);
  const composerDockRef = useRef<HTMLDivElement>(null);
  // The right-side status panel is complete inline In the middle of the message and input dock must be used the same distribution;
  // Otherwise, the panel will cover the original text rather than the joint layout.
  const summaryPanelInlineOffsetClassName =
    getConversationStatusPanelOffsetClassName(summaryPanelLayout);
  const contentWidthClassName = getConversationContentWidthClassName({
    centeredEmptyLayout,
    statusPanelLayout: summaryPanelLayout,
  });

  useEffect(() => {
    if (!hasRunningUnit) {
      return;
    }

    // while the assistant is working, the status document should show "working for N seconds" and progress over time;
    // The time of completion is determined by the fact of the agreement, builder I will refuse to take this UI The clock is used for the rounds that have ended.
    setLiveNowMs(Date.now());
    const timer = window.setInterval(() => {
      setLiveNowMs(Date.now());
    }, RUNNING_WORK_DURATION_TICK_MS);

    return () => window.clearInterval(timer);
  }, [hasRunningUnit]);

  useLayoutEffect(() => {
    const element = timelineRootRef.current;
    if (!element) return;

    // rail Changed by CSS container query After hiding, the entire history plot lost the same width
    // Qualification boundaries, remote control and narrow screens will also request all rows. Only read-only page Qualifications are synchronized here;
    // rail The discernment, occupation and transition remain completely CSS Judgment, not recovery composer The geometry measure.
    const commitWidth = (width: number) => {
      const normalizedWidth = Math.max(0, Math.round(width));
      setTurnNavigatorContainerWidthPx((current) =>
        current === normalizedWidth ? current : normalizedWidth,
      );
    };
    const readWidth = () => commitWidth(element.clientWidth);
    readWidth();

    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver((entries) => {
        const entry = entries[0];
        const borderBox = entry?.borderBoxSize?.[0];
        commitWidth(borderBox?.inlineSize ?? entry?.contentRect.width ?? element.clientWidth);
      });
      observer.observe(element);
      return () => observer.disconnect();
    }

    window.addEventListener("resize", readWidth);
    return () => window.removeEventListener("resize", readWidth);
  }, []);

  useEffect(() => {
    if (
      !shouldHydrateConversationTurnNavigatorDirectory({
        canLoadOlder,
        containerWidthPx: turnNavigatorContainerWidthPx,
        hasLoadHandler: Boolean(onLoadAllOlder),
        loadingOlder,
      })
    ) {
      return;
    }
    // terminal key must be with store turnNavigatorDirectoryRevision to synchronize.
    // Only use sessionKey + logEpoch The time, real-user query Additionally no change epoch,
    // The component layer terminal and permanent interruption, store Even failure cache cannot be re-detected.
    const hydrationKey = `${sessionKey}:${rowContext.logEpoch ?? "unknown"}:${turnNavigatorDirectoryRevision}`;
    const attempt = turnNavigatorHydrationAttemptRef.current;
    if (attempt.key !== hydrationKey) {
      if (attempt.retryTimer !== null) window.clearTimeout(attempt.retryTimer);
      Object.assign(attempt, {
        attemptCount: 0,
        key: hydrationKey,
        retryTimer: null,
        status: "idle" as const,
      });
    }
    if (attempt.status !== "idle" || !onLoadAllOlder) return;
    attempt.status = "in-flight";
    logger.debug("[v4-turn-navigator] List requests complete history", {
      attempt: attempt.attemptCount + 1,
      loadedRows: rows.length,
      sessionKey,
      totalRows: totalCount,
    });
    void onLoadAllOlder().then((result) => {
      if (attempt.key !== hydrationKey) return;
      if (result.status === "hydrated" || result.status === "not-enough-queries") {
        attempt.status = "terminal";
        return;
      }
      if (result.status === "stale") {
        attempt.status = "idle";
        return;
      }
      attempt.attemptCount += 1;
      const retryDelayMs = resolveConversationTurnNavigatorHydrationRetryDelayMs(
        attempt.attemptCount,
      );
      if (retryDelayMs === null) {
        attempt.status = "terminal";
        return;
      }
      attempt.status = "waiting";
      attempt.retryTimer = window.setTimeout(() => {
        if (attempt.key !== hydrationKey) return;
        attempt.retryTimer = null;
        attempt.status = "idle";
        setTurnNavigatorHydrationRetryRevision((revision) => revision + 1);
      }, retryDelayMs);
    });
  }, [
    canLoadOlder,
    loadingOlder,
    onLoadAllOlder,
    rowContext.logEpoch,
    rows,
    sessionKey,
    totalCount,
    turnNavigatorContainerWidthPx,
    turnNavigatorDirectoryRevision,
    turnNavigatorHydrationRetryRevision,
  ]);

  useEffect(
    () => () => {
      const timer = turnNavigatorHydrationAttemptRef.current.retryTimer;
      if (timer !== null) window.clearTimeout(timer);
    },
    [],
  );

  const getScrollElement = useCallback(() => scrollRef.current, []);
  const getItemKey = useCallback(
    (index: number) => virtualizedUnitsRef.current[index]?.key ?? index,
    [],
  );
  // High Cache Cache: The line of removal hanging (even) virtualizer Repair) replaces the fixed estimate with the last real measurement.
  const estimateSize = useCallback(
    (index: number) =>
      heightCacheRef.current?.estimate(
        getUnitHeightCacheKey(virtualizedUnitsRef.current[index]),
        DEFAULT_ROW_HEIGHT_ESTIMATE_PX,
      ) ?? DEFAULT_ROW_HEIGHT_ESTIMATE_PX,
    [],
  );
  // The dynamic high: virtualizer The elements inside the window ResizeObserver, The head of the high stream is re-called here;
  // At the same time, the real level is stable turnId and cache.
  const measureElement = useCallback((element: Element, entry: ResizeObserverEntry | undefined) => {
    const height = measureRowHeight(element, entry);
    const indexAttr = element.getAttribute("data-index");
    const unit = indexAttr === null ? undefined : virtualizedUnitsRef.current[Number(indexAttr)];
    const cacheKey = getUnitHeightCacheKey(unit);
    if (cacheKey !== undefined) {
      heightCacheRef.current?.set(cacheKey, height);
    }
    return height;
  }, []);

  const virtualizer = useVirtualizer({
    count: virtualizedUnits.length,
    getScrollElement,
    estimateSize,
    overscan: ROW_OVERSCAN,
    getItemKey,
    measureElement,
    // headerSlot (Share imported read-only block(s) with a scrolling container on the same side as the virtual list
    // Not to tell this deviation, the virtual window will scrollTop direct index item,
    // The entire window is removed from one header The height, the user rolling area will be empty.
    scrollMargin: headerSlotHeight,
  });
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item) => {
    return shouldAdjustVirtualizerForItemSizeChange({
      suppressAdjustment: suppressVirtualizerAdjustmentDuringRestoreRef.current,
      following: followingRef.current,
      contentWidthChanging: isContentWidthChanging(),
      itemEnd: item.end,
      scrollTop: scrollRef.current?.scrollTop ?? 0,
    });
  };
  const virtualRows = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();
  const turnNavigatorVirtualItems: ConversationTurnNavigatorVirtualItem[] = useMemo(() => {
    const historyItems = virtualRows.map((row) => ({
      index: row.index,
      size: row.size,
      start: row.start,
    }));
    if (liveUnitIndex === null) return historyItems;
    return [
      ...historyItems,
      {
        index: liveUnitIndex,
        start: totalSize,
        // live tail Not involved virtualizer Highness measurement; cover the remaining rolling zone for the directory to determine the current round.
        size: Number.MAX_SAFE_INTEGER - totalSize,
      },
    ];
  }, [liveUnitIndex, totalSize, virtualRows]);
  const mountedRowsKey = useMemo(
    () =>
      [
        ...virtualRows.map((row) => String(row.key)),
        ...(liveUnit === null ? [] : [String(liveUnit.key)]),
      ].join(":"),
    [liveUnit, virtualRows],
  );

  const markProgrammaticScroll = useCallback(() => {
    if (programmaticScrollFrameRef.current !== null) {
      window.cancelAnimationFrame(programmaticScrollFrameRef.current);
    }
    programmaticScrollFrameRef.current = window.requestAnimationFrame(() => {
      programmaticScrollFrameRef.current = null;
    });
  }, []);

  const commitFollowing = useCallback((following: boolean) => {
    if (followingRef.current === following) return;
    followingRef.current = following;
    setBackToBottomVisible(shouldShowBackToBottom(following, unitsRef.current.length));
  }, []);

  const clearUserScrollIntent = useCallback(() => {
    userScrollIntentRef.current = { intent: "none", observedAt: 0 };
    touchClientYRef.current = null;
    scrollbarPointerIdRef.current = null;
  }, []);

  const getActiveUserScrollIntent = useCallback((): TimelineUserScrollIntent => {
    const current = userScrollIntentRef.current;
    const interactionActive =
      touchClientYRef.current !== null || scrollbarPointerIdRef.current !== null;
    if (interactionActive) {
      return current.intent === "none" ? "unknown" : current.intent;
    }
    return Date.now() - current.observedAt <= USER_SCROLL_INTENT_TTL_MS ? current.intent : "none";
  }, []);

  const markLayoutScrollGuard = useCallback(() => {
    layoutScrollGuardUntilRef.current = Date.now() + LAYOUT_SCROLL_GUARD_MS;
  }, []);

  const markUserScrollIntent = useCallback(
    (intent: TimelineUserScrollIntent) => {
      if (intent === "none") return;
      userScrollIntentRef.current = { intent, observedAt: Date.now() };
      const element = scrollRef.current;
      // running -> terminal They will move in the same area live tail, Working history and triggering
      // virtualizer The high must be rolled up scroll Take the right to roll first before the incident, otherwise the end
      // layout effect It will be over following=true Turn the user back to the bottom.
      if (intent === "awayFromBottom" && element && element.scrollHeight > element.clientHeight) {
        commitFollowing(false);
      }
    },
    [commitFollowing],
  );

  const handleWheelCapture = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>) => {
      markUserScrollIntent(timelineWheelScrollIntent(event.deltaY));
    },
    [markUserScrollIntent],
  );

  const handleTouchStartCapture = useCallback((event: ReactTouchEvent<HTMLDivElement>) => {
    touchClientYRef.current = event.touches[0]?.clientY ?? null;
  }, []);

  const handleTouchMoveCapture = useCallback(
    (event: ReactTouchEvent<HTMLDivElement>) => {
      const nextClientY = event.touches[0]?.clientY;
      const previousClientY = touchClientYRef.current;
      if (nextClientY === undefined || previousClientY === null) return;
      markUserScrollIntent(timelineTouchScrollIntent(previousClientY, nextClientY));
      touchClientYRef.current = nextClientY;
    },
    [markUserScrollIntent],
  );

  const handleTouchEndCapture = useCallback(() => {
    touchClientYRef.current = null;
  }, []);

  const handleKeyDownCapture = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      markUserScrollIntent(
        timelineKeyboardScrollIntent({
          key: event.key,
          shiftKey: event.shiftKey,
          editableTarget: isEditableScrollTarget(event.target),
        }),
      );
    },
    [markUserScrollIntent],
  );

  const handlePointerDownCapture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      // The content area (especially composer It is not rotating intention; only scrollbar/in the empty life
      // scroll container It is not known to the direction, and then to the real scroll Decision of the point.
      if (event.target !== event.currentTarget) return;
      scrollbarPointerIdRef.current = event.pointerId;
      markUserScrollIntent("unknown");
    },
    [markUserScrollIntent],
  );

  const handlePointerEndCapture = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (scrollbarPointerIdRef.current === event.pointerId) {
      scrollbarPointerIdRef.current = null;
    }
  }, []);

  const syncMessageLayerMask = useCallback((element: HTMLDivElement) => {
    const messageLayer = messageLayerRef.current;
    if (!messageLayer) return;

    if (
      isAtBottom({
        scrollTop: element.scrollTop,
        viewportHeight: element.clientHeight,
        contentHeight: element.scrollHeight,
      })
    ) {
      // The message at the bottom is already at the end of the normal document flow and will not pass sticky composer;
      // Continue to retain mask It will be meaninglessly dissolving the last message, only when it rolls from the bottom it is necessary to cover.
      messageLayer.style.maskImage = "none";
      messageLayer.style.webkitMaskImage = "none";
      return;
    }

    const viewportHeight = element.clientHeight;
    const transparentStart = Math.max(
      0,
      viewportHeight - COMPOSER_MESSAGE_MASK_TRANSPARENT_HEIGHT_PX,
    );
    const opaqueEnd = Math.max(0, transparentStart - COMPOSER_MESSAGE_MASK_FADE_PX);
    const viewportTopInLayer = Math.max(0, element.scrollTop - messageLayer.offsetTop);
    const maskImage = `linear-gradient(to bottom, black 0, black ${opaqueEnd}px, transparent ${transparentStart}px, transparent 100%)`;

    // dock of transparency padding Can keep the screen focus ring, But the news will be revealed;
    // mask must follow scroll viewport Cut and only cut the news, cannot be cut off sticky composer with the button.
    messageLayer.style.maskImage = maskImage;
    messageLayer.style.webkitMaskImage = maskImage;
    messageLayer.style.maskPosition = `0 ${viewportTopInLayer}px`;
    messageLayer.style.webkitMaskPosition = `0 ${viewportTopInLayer}px`;
    messageLayer.style.maskSize = `100% ${viewportHeight}px`;
    messageLayer.style.webkitMaskSize = `100% ${viewportHeight}px`;
  }, []);

  const syncTurnNavigatorViewport = useCallback(
    (element: HTMLDivElement) => {
      syncMessageLayerMask(element);
      const viewportRect = element.getBoundingClientRect();
      const queryPositions: ConversationTurnNavigatorQueryPosition[] = [];
      for (const rowElement of element.querySelectorAll<HTMLElement>("[data-row-id]")) {
        const rowId = Number(rowElement.dataset.rowId);
        if (!Number.isSafeInteger(rowId) || !turnNavigatorQueryRowIdsRef.current.has(rowId)) {
          continue;
        }
        const rowRect = rowElement.getBoundingClientRect();
        const start = element.scrollTop + rowRect.top - viewportRect.top;
        queryPositions.push({ rowId, start, end: start + rowRect.height });
      }
      const nextViewport = {
        scrollOffsetPx: element.scrollTop,
        viewportHeightPx: element.clientHeight,
        // turn grade active Only with the fate turn The first article query. It has been charged here
        // The stability row anchor derive the current query; Virtually turn The component has not been charged again unit.
        activeQueryRowId: resolveConversationTurnNavigatorActiveQueryRowId({
          positions: queryPositions,
          scrollOffsetPx: element.scrollTop,
          viewportHeightPx: element.clientHeight,
        }),
      };
      setTurnNavigatorViewport((current) =>
        current.scrollOffsetPx === nextViewport.scrollOffsetPx &&
        current.viewportHeightPx === nextViewport.viewportHeightPx &&
        current.activeQueryRowId === nextViewport.activeQueryRowId
          ? current
          : nextViewport,
      );
    },
    [syncMessageLayerMask],
  );

  useLayoutEffect(() => {
    const scrollElement = scrollRef.current;
    const messageLayer = messageLayerRef.current;
    if (!scrollElement || !messageLayer) return;

    const sync = () => syncMessageLayerMask(scrollElement);
    sync();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(sync);
      observer.observe(scrollElement);
      observer.observe(messageLayer);
      return () => observer.disconnect();
    }

    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [syncMessageLayerMask, renderUnits.length === 0]);

  const buildCurrentScrollMemoryState = useCallback(
    (element: HTMLDivElement): ChatSessionScrollMemoryState => {
      const metrics = {
        scrollTop: element.scrollTop,
        viewportHeight: element.clientHeight,
        contentHeight: element.scrollHeight,
      };
      const wasPinnedToBottom = reconcileFollowingForContentAnchor({
        following: followingRef.current,
        metrics,
        lastObservedScrollTop: lastObservedScrollTopRef.current,
      });
      return {
        scrollTop: element.scrollTop,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
        wasPinnedToBottom,
        updatedAt: Date.now(),
      };
    },
    [],
  );

  const cacheCurrentScrollMemoryState = useCallback(
    (element: HTMLDivElement): ChatSessionScrollMemoryState => {
      const state = buildCurrentScrollMemoryState(element);
      if (scrollMemoryKey) {
        latestScrollMemoryStateRef.current = { key: scrollMemoryKey, state };
      }
      return state;
    },
    [buildCurrentScrollMemoryState, scrollMemoryKey],
  );

  const notifyScrollObserversAfterCommit = useCallback((element: HTMLDivElement) => {
    scheduleMicrotask(() => {
      if (scrollRef.current !== element) return;
      element.dispatchEvent(new Event("scroll"));
    });
  }, []);

  const captureScrollMemoryBeforeScopeMutation = useCallback(
    (previousKey: string | null): ConversationScrollMemoryScopeSnapshot | null => {
      const pendingRestore = pendingDetachedScrollRestoreRef.current;
      if (pendingRestore?.key === previousKey) {
        // Session data not yet available DOM Only to read the scattered scrollTop=0; Change at this time
        // The task cannot cover the original memory with a free time line, it must be kept untouched detached Restore the intention.
        return pendingRestore;
      }
      const element = scrollRef.current;
      if (!previousKey || !element) return null;
      return {
        key: previousKey,
        state: buildCurrentScrollMemoryState(element),
      };
    },
    [buildCurrentScrollMemoryState],
  );

  const commitCapturedScrollMemory = useCallback(
    (snapshot: ConversationScrollMemoryScopeSnapshot | null) => {
      if (!snapshot) return;
      latestScrollMemoryStateRef.current = snapshot;
      saveChatSessionScrollMemoryState(snapshot.key, snapshot.state);
    },
    [],
  );

  // The bottom must instant (scrollTop The value : smooth The middle will be scroll The wrong reading is “from the bottom”.
  const scrollToBottom = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    markProgrammaticScroll();
    // Keep the full welcome when it fits; a short or narrow draft must expose the composer footer.
    element.scrollTop = newestFirstRef.current || (responsiveCenteredEmptyLayout && element.scrollHeight <= element.clientHeight)
      ? 0 : element.scrollHeight;
    // Read back the downpoint account after the rotating system (the browser will turn the value to the maximum rotating distance).
    lastObservedScrollTopRef.current = element.scrollTop;
    syncTurnNavigatorViewport(element);
    userAdjustedScrollSinceRestoreRef.current = false;
    cacheCurrentScrollMemoryState(element);
    notifyScrollObserversAfterCommit(element);
  }, [
    cacheCurrentScrollMemoryState,
    responsiveCenteredEmptyLayout,
    markProgrammaticScroll,
    notifyScrollObserversAfterCommit,
    syncTurnNavigatorViewport,
  ]);

  const stickyDock = Boolean(bottomDock) && !centeredEmptyLayout;
  useLayoutEffect(() => {
    if (stickyDock && scrollRef.current && composerDockRef.current) {
      return installInlineApprovalClearance(scrollRef.current, composerDockRef.current);
    }
  }, [stickyDock]);

  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    const dock = composerDockRef.current;
    if (!centeredEmptyLayout || !viewport || !dock) return;
    const exposeComposer = () => {
      if (!followingRef.current || getActiveUserScrollIntent() === "awayFromBottom") return;
      markLayoutScrollGuard();
      scrollToBottom();
    };
    exposeComposer();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", exposeComposer);
      return () => window.removeEventListener("resize", exposeComposer);
    }
    // Empty drafts have no message/live-tail element for the usual following observers.
    const observer = new ResizeObserver(exposeComposer);
    observer.observe(viewport);
    observer.observe(dock);
    return () => observer.disconnect();
  }, [centeredEmptyLayout, getActiveUserScrollIntent, markLayoutScrollGuard, scrollToBottom]);

  useLayoutEffect(() => {
    const contentColumn = virtualHistoryRef.current;
    if (!contentColumn || typeof ResizeObserver === "undefined") return;

    stableContentWidthRef.current = contentColumn.clientWidth;
    const observer = new ResizeObserver(() => {
      const nextWidth = contentColumn.clientWidth;
      if (nextWidth === stableContentWidthRef.current) return;

      // Changes in width will make the virtual line set up again; gradual compensation or gradual follow-up will occur
      // continuously rewrite scrollTop. resize During the period, both are suspended, and after stability, only one final finish is performed.
      contentWidthResizeActiveRef.current = true;
      if (contentWidthResizeSettleTimerRef.current !== null) {
        window.clearTimeout(contentWidthResizeSettleTimerRef.current);
      }
      contentWidthResizeSettleTimerRef.current = window.setTimeout(() => {
        stableContentWidthRef.current = contentColumn.clientWidth;
        contentWidthResizeActiveRef.current = false;
        contentWidthResizeSettleTimerRef.current = null;
        if (followingRef.current) {
          scrollToBottom();
        }
      }, CONTENT_WIDTH_RESIZE_SETTLE_MS);
    });
    observer.observe(contentColumn);

    return () => {
      observer.disconnect();
      if (contentWidthResizeSettleTimerRef.current !== null) {
        window.clearTimeout(contentWidthResizeSettleTimerRef.current);
        contentWidthResizeSettleTimerRef.current = null;
      }
      contentWidthResizeActiveRef.current = false;
    };
  }, [renderUnits.length === 0, scrollToBottom]);

  // Row 2086: while a reply streams and the reader follows, hold still until the response edge passes the
  // trigger point, then make one short eased step that lands it on the settle point.
  const stepAnimationRef = useRef<number | null>(null);
  const windowStepFollow = useCallback(
    (scrollElement: HTMLDivElement, liveElement: HTMLElement): boolean => {
      const { streamingFollow, streamingStep } = useChatReadingStore.getState();
      if (streamingFollow !== "window-steps" || !liveUnit?.isRunning) return false;
      const dockHeight = composerDockRef.current?.offsetHeight ?? 0;
      const viewportHeight = Math.max(0, scrollElement.clientHeight - dockHeight);
      const edgeInViewport =
        liveElement.getBoundingClientRect().bottom - scrollElement.getBoundingClientRect().top;
      const delta = streamingStepDelta({ following: true, edgeInViewport, viewportHeight, settings: streamingStep });
      if (delta <= 0 || stepAnimationRef.current !== null) return true;
      const start = scrollElement.scrollTop;
      const startedAt = performance.now();
      const tick = (now: number) => {
        if (getActiveUserScrollIntent() !== "none") {
          stepAnimationRef.current = null;
          return;
        }
        const progress = Math.min(1, (now - startedAt) / WINDOW_STEP_DURATION_MS);
        markProgrammaticScroll();
        scrollElement.scrollTop = start + delta * easeStep(progress);
        lastObservedScrollTopRef.current = scrollElement.scrollTop;
        if (progress < 1) stepAnimationRef.current = requestAnimationFrame(tick);
        else stepAnimationRef.current = null;
      };
      stepAnimationRef.current = requestAnimationFrame(tick);
      return true;
    },
    [getActiveUserScrollIntent, liveUnit?.isRunning, markProgrammaticScroll],
  );
  useEffect(
    () => () => {
      if (stepAnimationRef.current !== null) cancelAnimationFrame(stepAnimationRef.current);
    },
    [],
  );

  useLayoutEffect(() => {
    const element = liveTailRef.current;
    const cacheKey = getUnitHeightCacheKey(liveUnit ?? undefined);
    if (!element || cacheKey === undefined) return;

    const cacheHeight = (entry?: ResizeObserverEntry) => {
      const height = measureRowHeight(element, entry);
      heightCacheRef.current?.set(cacheKey, height);
      return height;
    };
    let observedHeight = cacheHeight();
    if (typeof ResizeObserver === "undefined") return;

    // projection revision The Father layout effect Maybe earlier Markdown The tree is ultimately high
    // previous observer Only cache height, the text will first loading Down to the bottom, follow commit only supplemented scrollTop.
    // ResizeObserver Getting real height before painting, here only still has following The power to roll is synchronized;
    // The user has been rolled (including scroll event The competition that has not yet been included) is only cache and does not take back the reading position.
    const observer = new ResizeObserver((entries) => {
      const nextHeight = cacheHeight(entries[0]);
      if (nextHeight === observedHeight) return;
      observedHeight = nextHeight;

      const scrollElement = scrollRef.current;
      if (!scrollElement) return;
      markLayoutScrollGuard();
      const following = reconcileFollowingForContentAnchor({
        following: followingRef.current,
        metrics: {
          scrollTop: scrollElement.scrollTop,
          viewportHeight: scrollElement.clientHeight,
          contentHeight: scrollElement.scrollHeight,
        },
        lastObservedScrollTop: lastObservedScrollTopRef.current,
        userScrollIntent: getActiveUserScrollIntent(),
      });
      commitFollowing(following);
      if (anchorActionAfterContentChange(following, isContentWidthChanging()) === "stickToBottom") {
        if (!windowStepFollow(scrollElement, element)) scrollToBottom();
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [
    commitFollowing,
    getActiveUserScrollIntent,
    isContentWidthChanging,
    liveUnit?.key,
    markLayoutScrollGuard,
    scrollToBottom,
    windowStepFollow,
  ]);

  const saveCurrentScrollMemory = useCallback(() => {
    const key = scrollMemoryKey;
    const element = scrollRef.current;
    if (!key) return;
    const pendingRestore = pendingDetachedScrollRestoreRef.current;
    const cached = latestScrollMemoryStateRef.current;
    const cachedState = cached?.key === key ? cached.state : null;
    const state =
      pendingRestore?.key === key
        ? pendingRestore.state
        : element
          ? cacheCurrentScrollMemoryState(element)
          : cachedState;
    if (state) saveChatSessionScrollMemoryState(key, state);
  }, [cacheCurrentScrollMemoryState, scrollMemoryKey]);

  const restoreScrollMemory = useCallback(
    (state: ChatSessionScrollMemoryState) => {
      const element = scrollRef.current;
      if (!element) return;
      clearUserScrollIntent();
      markProgrammaticScroll();
      element.scrollTop = resolveChatSessionScrollRestoreTop(state, element);
      lastObservedScrollTopRef.current = element.scrollTop;
      followingRef.current = false;
      setBackToBottomVisible(shouldShowBackToBottom(false, unitsRef.current.length));
      syncTurnNavigatorViewport(element);
      userAdjustedScrollSinceRestoreRef.current = false;
      cacheCurrentScrollMemoryState(element);
    },
    [
      cacheCurrentScrollMemoryState,
      clearUserScrollIntent,
      markProgrammaticScroll,
      syncTurnNavigatorViewport,
    ],
  );

  const handleScroll = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    const programmaticScroll =
      programmaticScrollFrameRef.current !== null &&
      Math.abs(element.scrollTop - lastObservedScrollTopRef.current) < 1;
    const userScrollIntent = getActiveUserScrollIntent();
    // User entry priority; the rest scroll If it falls into the content/The high guard It is considered to be a compensation, guard outside of
    // Unclassed events continue to be processed according to the real user rolling, compatible with the original rolling bar and support technology.
    const scrollSource =
      userScrollIntent !== "none"
        ? "user"
        : programmaticScroll
          ? "programmatic"
          : Date.now() <= layoutScrollGuardUntilRef.current
            ? "layout"
            : "user";
    // virtualizer of origin offset observer will be first React onScroll Accounts; here you can confirm it
    // The reality after the recovery scrollTop. The user rolls should also immediately end the protection window and return the rolling right to the user.
    if (scrollSource !== "layout") {
      suppressVirtualizerAdjustmentDuringRestoreRef.current = false;
    }
    lastObservedScrollTopRef.current = element.scrollTop;
    syncTurnNavigatorViewport(element);
    const following = resolveFollowingAfterScroll({
      following: followingRef.current,
      source: scrollSource,
      metrics: {
        scrollTop: element.scrollTop,
        viewportHeight: element.clientHeight,
        contentHeight: element.scrollHeight,
      },
    });
    commitFollowing(following);
    if (scrollSource === "user") {
      pendingDetachedScrollRestoreRef.current = null;
      userAdjustedScrollSinceRestoreRef.current = true;
      saveCurrentScrollMemory();
    }
    // only when 64px At the top of the page, the user will first hit the window boundary and then see the content jumping in; two in advance
    // View front, let the desktop and the phone Web shared renderer Complete the page before the user reaches the border.
    const loadOlder = loadOlderRef.current;
    const triggerPx = historyPrefetchTriggerPx(element.clientHeight);
    // Newest first puts the oldest turns at the bottom: "near the end of history" is the distance from the bottom.
    const newestFirstNow = newestFirstRef.current;
    if (
      shouldTriggerLoadOlder({
        scrollTop: newestFirstNow
          ? element.scrollHeight - element.clientHeight - element.scrollTop
          : element.scrollTop,
        canLoadOlder: loadOlder.canLoadOlder,
        loadingOlder: loadOlder.loadingOlder,
        triggerPx,
      })
    ) {
      // Precedent to over viewport + overscan The old is visible turn will be removed, DOM cannot be transmitted
      // commit Save here; Save here virtualizer according to stability turn key to maintain measurement The starting point.
      const anchorMeasurement = newestFirstNow ? undefined : virtualizer.getVirtualItemForOffset(element.scrollTop);
      const anchorUnit = anchorMeasurement
        ? virtualizedUnitsRef.current[anchorMeasurement.index]
        : undefined;
      pendingPrependVirtualAnchorRef.current =
        anchorMeasurement && anchorUnit?.key === anchorMeasurement.key
          ? {
              key: anchorUnit.key,
              offsetTop: anchorMeasurement.start - element.scrollTop,
              start: anchorMeasurement.start,
            }
          : null;
      logger.debug("[v4-timeline] Close to the top of the historical window, automatic pre-order faster", {
        scrollTop: element.scrollTop,
        triggerPx,
      });
      loadOlder.onLoadOlder?.();
    }
  }, [
    commitFollowing,
    getActiveUserScrollIntent,
    saveCurrentScrollMemory,
    syncTurnNavigatorViewport,
    virtualizer,
  ]);

  const handleBackToBottom = useCallback(() => {
    pendingDetachedScrollRestoreRef.current = null;
    clearUserScrollIntent();
    commitFollowing(true);
    scrollToBottom();
    // scrollToBottom Updated within the component ref; If the user clicks on the task immediately, scope
    // cleanup/scroll The event may not work yet, old Map It will bring the next recovery back to the center and even the top.
    saveCurrentScrollMemory();
  }, [clearUserScrollIntent, commitFollowing, saveCurrentScrollMemory, scrollToBottom]);

  useLayoutEffect(() => {
    if (!scrollToBottomActionRef) return;
    scrollToBottomActionRef.current = handleBackToBottom;
    return () => {
      // Just clean up the registration of this instance and avoid cutting pane Old time cleanup covered new timeline.
      if (scrollToBottomActionRef.current === handleBackToBottom) {
        scrollToBottomActionRef.current = null;
      }
    };
  }, [handleBackToBottom, scrollToBottomActionRef]);

  const scrollToQuery = useCallback(
    (target: { unitIndex: number; rowId: number }, behavior: ScrollBehavior = "auto") => {
      clearUserScrollIntent();
      commitFollowing(false);
      if (turnNavigatorJumpFrameRef.current !== null) {
        window.cancelAnimationFrame(turnNavigatorJumpFrameRef.current);
        turnNavigatorJumpFrameRef.current = null;
      }

      const scrollMountedQuery = (element: HTMLDivElement): boolean => {
        const rowElement = element.querySelector<HTMLElement>(`[data-row-id="${target.rowId}"]`);
        if (!rowElement) return false;
        const targetTop =
          element.scrollTop +
          rowElement.getBoundingClientRect().top -
          element.getBoundingClientRect().top;
        if (behavior === "auto") {
          element.scrollTop = targetTop;
        } else {
          element.scrollTo({ top: targetTop, behavior });
        }
        lastObservedScrollTopRef.current = element.scrollTop;
        syncTurnNavigatorViewport(element);
        logger.debug("[v4-turn-navigator] Location of Users query", {
          behavior,
          rowId: target.rowId,
          unitIndex: target.unitIndex,
        });
        return true;
      };

      const element = scrollRef.current;
      if (!element || scrollMountedQuery(element)) return;

      // product turn It is the smallest charging unit of the virtual list steer query It is a point in the unit. when the goal is not charged
      // No animation covered first turn, Again by user motion Preference is accurate row, cannot return turn The beginning.
      if (target.unitIndex === liveUnitIndex) {
        const liveTail = liveTailRef.current;
        if (liveTail) {
          element.scrollTop =
            element.scrollTop +
            liveTail.getBoundingClientRect().top -
            element.getBoundingClientRect().top;
        }
      } else {
        virtualizer.scrollToIndex(target.unitIndex, {
          align: "start",
          behavior: "auto",
        });
      }

      let remainingAttempts = 12;
      const alignMountedQuery = () => {
        turnNavigatorJumpFrameRef.current = null;
        const currentElement = scrollRef.current;
        if (currentElement && scrollMountedQuery(currentElement)) return;
        remainingAttempts -= 1;
        if (remainingAttempts <= 0) {
          logger.warn("[v4-turn-navigator] query Overtime load", {
            rowId: target.rowId,
            unitIndex: target.unitIndex,
          });
          return;
        }
        turnNavigatorJumpFrameRef.current = window.requestAnimationFrame(alignMountedQuery);
      };
      turnNavigatorJumpFrameRef.current = window.requestAnimationFrame(alignMountedQuery);
    },
    [clearUserScrollIntent, commitFollowing, liveUnitIndex, syncTurnNavigatorViewport, virtualizer],
  );

  useLayoutEffect(() => {
    // Jump to previous / next prompt (specs/task-quick-actions.md §5), for this session only.
    const handlePromptJump = (event: Event) => {
      const detail = (event as CustomEvent<PromptJumpDetail>).detail;
      if (!detail || detail.taskId !== sessionKey) return;
      event.preventDefault();
      // O(1) indexed query resolution using maintained ThreadRenderUnitIndex instead of scanning all units.
      const queries = renderUnitIndex.promptQueries;
      const activeRowId = turnNavigatorViewport.activeQueryRowId;
      const element = scrollRef.current;
      const activeElement =
        element && activeRowId !== undefined
          ? element.querySelector<HTMLElement>(`[data-row-id="${activeRowId}"]`)
          : null;
      const activeOffsetPx =
        element && activeElement
          ? activeElement.getBoundingClientRect().top - element.getBoundingClientRect().top
          : null;
      let target: { unitIndex: number; rowId: number } | null = null;
      if (activeRowId !== undefined) {
        const currentIndex = renderUnitIndex.promptQueryIndexByRowId.get(activeRowId);
        if (currentIndex !== undefined) {
          if (detail.direction === "previous") {
            const candidate =
              activeOffsetPx !== null && activeOffsetPx < -8
                ? queries[currentIndex]
                : queries[currentIndex - 1];
            if (candidate) target = { unitIndex: candidate.unitIndex, rowId: candidate.rowId };
          } else {
            const candidate = queries[currentIndex + 1];
            if (candidate) target = { unitIndex: candidate.unitIndex, rowId: candidate.rowId };
          }
        }
      }
      if (!target) {
        target = resolvePromptJumpTarget({
          queries,
          activeRowId,
          activeRowOffsetPx: activeOffsetPx,
          direction: detail.direction,
        });
      }
      if (target) scrollToQuery(target);
    };
    window.addEventListener(PROMPT_JUMP_EVENT, handlePromptJump);
    const removePromptJump = () => window.removeEventListener(PROMPT_JUMP_EVENT, handlePromptJump);
    if (!scrollToQueryActionRef) return removePromptJump;
    const action = (target: { unitIndex: number; rowId: number }) => {
      scrollToQuery(target);
    };
    scrollToQueryActionRef.current = action;
    return () => {
      removePromptJump();
      if (scrollToQueryActionRef.current === action) {
        scrollToQueryActionRef.current = null;
      }
    };
  }, [
    renderUnitIndex,
    scrollToQuery,
    scrollToQueryActionRef,
    sessionKey,
    turnNavigatorViewport.activeQueryRowId,
  ]);

  useEffect(
    () => () => {
      if (turnNavigatorJumpFrameRef.current !== null) {
        window.cancelAnimationFrame(turnNavigatorJumpFrameRef.current);
        turnNavigatorJumpFrameRef.current = null;
      }
    },
    [sessionKey],
  );

  const scrollToUnit = useCallback(
    (unitIndex: number, behavior: ScrollBehavior = "auto") => {
      clearUserScrollIntent();
      commitFollowing(false);
      if (unitIndex === liveUnitIndex) {
        const element = scrollRef.current;
        const liveTail = liveTailRef.current;
        if (!element || !liveTail) return;
        const targetTop =
          element.scrollTop +
          liveTail.getBoundingClientRect().top -
          element.getBoundingClientRect().top;
        if (behavior === "auto") {
          element.scrollTop = targetTop;
        } else {
          element.scrollTo({ top: targetTop, behavior });
        }
        lastObservedScrollTopRef.current = element.scrollTop;
        syncTurnNavigatorViewport(element);
        return;
      }
      virtualizer.scrollToIndex(unitIndex, { align: "start", behavior });
    },
    [clearUserScrollIntent, commitFollowing, liveUnitIndex, syncTurnNavigatorViewport, virtualizer],
  );

  const findExcerpt = useConversationTimelineFind({
    rootRef: scrollRef,
    renderUnits,
    rows,
    mountedRowsKey,
    canLoadOlder,
    loadingOlder,
    onLoadOlder,
    sessionPhase,
    conversationFindQuery,
    conversationFindActiveIndex,
    conversationFindNavigationRequestId,
    onConversationFindMatchStateChange,
    searchResultHighlightRequest,
    onSearchResultHighlightDone,
    scrollToUnit,
  });

  const saveCurrentScrollMemoryRef = useRef(saveCurrentScrollMemory);
  saveCurrentScrollMemoryRef.current = saveCurrentScrollMemory;

  useLayoutEffect(() => {
    return () => {
      // When Really Discharge DOM is still there; scope Updated by before-mutation capture Read the old DOM.
      saveCurrentScrollMemoryRef.current();
    };
  }, []);

  const rowCount = renderUnits.length;
  const rowWindowKey = `${rows.length}:${rows[0]?.rowId ?? "none"}:${rows[rows.length - 1]?.rowId ?? "none"}`;
  const pendingGuideKey = pendingGuides.map((item) => item.queueItemId).join(":");

  // V4 Remove the old ChatView rolled hook after that, sessionKey effect still steep down to the bottom,
  // resulting in the remains renderer-local Memory modules are completely broken. here is high cleaning and re- measure After the scope
  // Recovery; the first layout Write the anti-flash action immediately, and the next frame corrects the asymptomatic altitude, but the scrolling rights must be given to the user.
  useLayoutEffect(() => {
    clearUserScrollIntent();
    heightCacheRef.current?.clear();
    // prepend The line is restored: rowId Repeat sessions can be prohibited, and the first session is not compared.
    prependAnchorRef.current = { firstRowId: null, totalSize: 0 };
    pendingPrependVirtualAnchorRef.current = null;
    // draft It is supposed that the bottom will remain old virtualizer.scrollOffset; Recovering to write scroll Before the incident,
    // Continuing to the old offset Correction will bring back the historic location that has been recovered draft of the point.
    suppressVirtualizerAdjustmentDuringRestoreRef.current = true;
    virtualizer.measure();
    userAdjustedScrollSinceRestoreRef.current = false;

    const restoredState = readChatSessionScrollMemoryState(scrollMemoryKey);
    const pendingRestoreWait = resolvePendingScrollMemoryRestoreWait(
      restoredState,
      scrollRef.current,
      unitsRef.current.length > 0,
    );
    pendingDetachedScrollRestoreRef.current =
      scrollMemoryKey && restoredState && pendingRestoreWait
        ? {
            key: scrollMemoryKey,
            rowWindowKey,
            state: restoredState,
            waitFor: pendingRestoreWait,
          }
        : null;
    const restore = () => {
      if (!restoredState || restoredState.wasPinnedToBottom === true) {
        suppressVirtualizerAdjustmentDuringRestoreRef.current = false;
        followingRef.current = initialFollowing();
        setBackToBottomVisible(false);
        scrollToBottom();
        return;
      }
      restoreScrollMemory(restoredState);
    };

    restore();
    let releaseGuardFrame: number | null = null;
    const correctionFrame = window.requestAnimationFrame(() => {
      if (!userAdjustedScrollSinceRestoreRef.current) {
        restore();
      }
      releaseGuardFrame = window.requestAnimationFrame(() => {
        suppressVirtualizerAdjustmentDuringRestoreRef.current = false;
      });
    });
    return () => {
      window.cancelAnimationFrame(correctionFrame);
      if (releaseGuardFrame !== null) {
        window.cancelAnimationFrame(releaseGuardFrame);
      }
      suppressVirtualizerAdjustmentDuringRestoreRef.current = false;
    };
  }, [
    clearUserScrollIntent,
    restoreScrollMemory,
    scrollMemoryKey,
    scrollToBottom,
    sessionKey,
    virtualizer,
  ]);

  useLayoutEffect(() => {
    const pendingRestore = pendingDetachedScrollRestoreRef.current;
    if (rowCount === 0 || !pendingRestore || pendingRestore.key !== scrollMemoryKey) {
      return;
    }

    // session scope Often before rows The subscription is completed; only in scope commit and the next
    // Restoration will bring history scrollTop It becomes 0. After the first set of content arrived, it was re-loading, and again waiting for a repair to be high.
    suppressVirtualizerAdjustmentDuringRestoreRef.current = true;
    restoreScrollMemory(pendingRestore.state);
    let releaseGuardFrame: number | null = null;
    const correctionFrame = window.requestAnimationFrame(() => {
      if (
        pendingDetachedScrollRestoreRef.current === pendingRestore &&
        !userAdjustedScrollSinceRestoreRef.current
      ) {
        restoreScrollMemory(pendingRestore.state);
      }
      releaseGuardFrame = window.requestAnimationFrame(() => {
        if (
          pendingDetachedScrollRestoreRef.current === pendingRestore &&
          canReleasePendingScrollMemoryRestore(
            pendingRestore,
            scrollRef.current,
            rowCount,
            canLoadOlder || totalCount > rows.length,
            rowWindowKey,
          )
        ) {
          pendingDetachedScrollRestoreRef.current = null;
        }
        suppressVirtualizerAdjustmentDuringRestoreRef.current = false;
      });
    });

    return () => {
      window.cancelAnimationFrame(correctionFrame);
      if (releaseGuardFrame !== null) {
        window.cancelAnimationFrame(releaseGuardFrame);
      }
      suppressVirtualizerAdjustmentDuringRestoreRef.current = false;
    };
  }, [
    canLoadOlder,
    restoreScrollMemory,
    rowCount,
    rowWindowKey,
    scrollMemoryKey,
    totalCount,
    totalSize,
  ]);

  // prepend and determined: loadOlder Previous PostHistory Moving scrollTop, Reading is not jumping.
  // There is turn key=turnId The measurement cache is unfunctional → The front is only high delta, scrollTop += delta
  // That is, recovering the point of turn (pre-design, without flashing); this effect declares that the effect is switched after the session switching effect commit on
  // First re-set the base line and then counter, prevent cross-session rowId The wrong judgment is advanced.
  useLayoutEffect(() => {
    const prev = prependAnchorRef.current;
    const nextFirstRowId = rowsRef.current[0]?.rowId ?? null;
    const nextTotalSize = virtualizer.getTotalSize();
    const pendingRestore = pendingDetachedScrollRestoreRef.current;
    const pendingRestoreOwnsAnchor = pendingRestore?.key === scrollMemoryKey;
    const didPrepend =
      prev.firstRowId !== null && nextFirstRowId !== null && nextFirstRowId < prev.firstRowId;
    let viewportAdjustment: number | null = null;
    if (didPrepend && !pendingRestoreOwnsAnchor && scrollRef.current) {
      const previousVirtualAnchor = pendingPrependVirtualAnchorRef.current;
      const nextAnchorMeasurement = previousVirtualAnchor
        ? virtualizer.measurementsCache.find(
            (measurement) => measurement.key === previousVirtualAnchor.key,
          )
        : undefined;
      if (previousVirtualAnchor && nextAnchorMeasurement) {
        viewportAdjustment = prependVirtualAnchorAdjustment(
          previousVirtualAnchor,
          {
            key: previousVirtualAnchor.key,
            offsetTop: previousVirtualAnchor.offsetTop,
            start: nextAnchorMeasurement.start,
          },
          scrollRef.current.scrollTop,
        );
      }
    }
    if (didPrepend) pendingPrependVirtualAnchorRef.current = null;
    const adjustment = pendingRestoreOwnsAnchor
      ? null
      : (viewportAdjustment ??
        prependScrollAdjustment({
          prevFirstRowId: prev.firstRowId,
          nextFirstRowId,
          prevTotalSize: prev.totalSize,
          nextTotalSize,
        }));
    if (adjustment !== null && scrollRef.current) {
      const element = scrollRef.current;
      markLayoutScrollGuard();
      element.scrollTop += adjustment;
      // The programming is equal to the account, avoiding being put down on the account as ”not observed rolling”.
      lastObservedScrollTopRef.current = element.scrollTop;
      syncTurnNavigatorViewport(element);
      cacheCurrentScrollMemoryState(element);
      // When a thousand lines were put before, measurement cache and scrollTop will be the same commit
      // to update, Chromium It may be originally united scroll The notification, virtualizer Still as old offset The front screen,
      // “The rotating line is on the bottom, but the original text is empty.” commit Read-only notifications after the end drop; if the same frame exists
      // user wheel/pointer The intention, handleScroll They will be recognized priority user, Not taking back the right to roll.
      notifyScrollObserversAfterCommit(element);
    }
    // The memory to be recovered has the present commit the coordinate system; do not allow prepend Take the temporary clamp Value again
    // Rescue and recovery effect will be the same commit The next round will be highly restored to the original position according to the final content.
    prependAnchorRef.current = {
      firstRowId: nextFirstRowId,
      totalSize: nextTotalSize,
    };
  });

  // The bottom line: Content change (new line) / The flow delta / Dynamic High Repair → totalSize When the change,
  // Follow in the bottom, dismantle follow to keep reading location. useLayoutEffect Finish the bottom before painting, avoid flashing.
  // terminal Migration at the same time live tail, Automatic history and
  // to provoke virtualizer Multiple stages of measurement; these scrollTop Returns to the layout, must be kept following.
  // If there is a user rolling up, capture handler First to register awayFromBottom, this effect must be placed.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    markLayoutScrollGuard();
    if (element) {
      const following = reconcileFollowingForContentAnchor({
        following: followingRef.current,
        metrics: {
          scrollTop: element.scrollTop,
          viewportHeight: element.clientHeight,
          contentHeight: element.scrollHeight,
        },
        lastObservedScrollTop: lastObservedScrollTopRef.current,
        userScrollIntent: getActiveUserScrollIntent(),
      });
      commitFollowing(following);
    }
    if (
      anchorActionAfterContentChange(followingRef.current, isContentWidthChanging()) ===
      "stickToBottom"
    ) {
      scrollToBottom();
    }
  }, [
    getActiveUserScrollIntent,
    isContentWidthChanging,
    markLayoutScrollGuard,
    commitFollowing,
    headerSlotHeight,
    pendingGuideKey,
    rowCount,
    rows,
    scrollToBottom,
    totalSize,
  ]);

  useLayoutEffect(() => {
    if (scrollRef.current) {
      syncTurnNavigatorViewport(scrollRef.current);
    }
  }, [pendingGuideKey, rowCount, syncTurnNavigatorViewport, totalSize]);

  // The empty (as editUserQuery The large scope rewind): Restart to follow and pick up the button,
  // The following re-appearance of the walk above effect to the bottom.
  useEffect(() => {
    if (rowCount === 0) {
      if (pendingDetachedScrollRestoreRef.current?.key === scrollMemoryKey) {
        return;
      }
      followingRef.current = initialFollowing();
      if (backToBottomVisible) {
        setBackToBottomVisible(false);
      }
    }
  }, [rowCount, backToBottomVisible, scrollMemoryKey]);

  useEffect(() => {
    return () => {
      if (programmaticScrollFrameRef.current !== null) {
        window.cancelAnimationFrame(programmaticScrollFrameRef.current);
        programmaticScrollFrameRef.current = null;
      }
    };
  }, []);

  const recordingScope = toolRecordingScope(rowContext);

  // raw projection row with the turn After the merger render unit not the same measurement unit;
  // Separate exposure can allow recovery/Page verification is no longer visible unit Mistake is permanent row.
  return (
    <AnswerCardRevisionContext.Provider value={answerCardRevisions}>
    <SharedTooltipProvider>
    <TaskRowsProvider rows={rows} olderHistoryUnloaded={canLoadOlder}>
    <InteractiveAnswerStateProvider scopeKey={JSON.stringify([rowContext.workspaceIdentity?.trim() || rowContext.workspacePath, rowContext.sessionId, sessionKey, rowContext.logEpoch])}>
    <div ref={timelineRootRef} className="relative flex min-h-0 flex-1 flex-col">
      <ActivityBreadcrumbBar breadcrumb={activityBreadcrumb.breadcrumb} onFold={activityBreadcrumb.fold} />
      {findExcerpt}
      {recordingScope && recordingRows ? <ConversationToolOutputRecording key={recordingScope} scope={recordingScope} rows={recordingRows} /> : null}
      {selectionActions ? (
        <ConversationSelectionTooltip
          rootRef={scrollRef}
          rows={rows}
          sourceSessionId={sessionKey}
          enabled={selectionActions.enabled}
          sideActionDisabled={selectionActions.sideActionDisabled}
          onAddToCurrentTask={selectionActions.onAddToCurrentTask}
          onAskInSideChat={selectionActions.onAskInSideChat}
          onQuoteInReply={selectionActions.onQuoteInReply}
          onTranslate={selectionActions.onTranslate}
          onCite={selectionActions.onCite}
        />
      ) : null}
      <ConversationScrollMemoryScopeCapture
        scopeKey={scrollMemoryKey}
        capture={captureScrollMemoryBeforeScopeMutation}
        commit={commitCapturedScrollMemory}
      />
      {/* Chapter rail (specs/session-chapters.md); nothing outside a saved task's conversation. */}
      <ChapterRail
        rows={rows}
        renderUnits={renderUnits}
        activeRowId={turnNavigatorViewport.activeQueryRowId}
        canLoadOlder={Boolean(canLoadOlder)}
        loadingOlder={Boolean(loadingOlder)}
        onLoadAllOlder={onLoadAllOlder}
        onJump={scrollToQuery}
      />
      {hideTurnNavigator ? null : (
        <>
          <ConversationTurnNavigator
            renderUnits={renderUnitsPartition}
            isHydratingDirectory={loadingOlder}
            scrollOffsetPx={virtualizer.scrollOffset ?? turnNavigatorViewport.scrollOffsetPx}
            viewportHeightPx={
              virtualizer.scrollRect?.height ?? turnNavigatorViewport.viewportHeightPx
            }
            virtualItems={turnNavigatorVirtualItems}
            activeQueryRowId={turnNavigatorViewport.activeQueryRowId}
            onJumpToQuery={scrollToQuery}
          />
          <ConversationTurnMinimap
            renderUnits={renderUnits}
            scrollOffsetPx={virtualizer.scrollOffset ?? turnNavigatorViewport.scrollOffsetPx}
            viewportHeightPx={
              virtualizer.scrollRect?.height ?? turnNavigatorViewport.viewportHeightPx
            }
            virtualItems={turnNavigatorVirtualItems}
            activeQueryRowId={turnNavigatorViewport.activeQueryRowId}
            onJumpToQuery={scrollToQuery}
          />
        </>
      )}
      <div
        ref={scrollRef}
        data-testid={TID_V4_TIMELINE}
        data-v4-timeline-scroll="true"
        data-session-key={sessionKey}
        data-markdown-table-layout-root="true"
        data-row-count={rows.length}
        data-window-row-count={rows.length}
        data-render-unit-count={renderUnits.length}
        data-total-row-count={totalCount}
        data-following={backToBottomVisible ? "false" : "true"}
        data-loading-older={loadingOlder ? "true" : "false"}
        onKeyDownCapture={handleKeyDownCapture}
        onPointerCancelCapture={handlePointerEndCapture}
        onPointerDownCapture={handlePointerDownCapture}
        onPointerUpCapture={handlePointerEndCapture}
        onScroll={handleScroll}
        onTouchCancelCapture={handleTouchEndCapture}
        onTouchEndCapture={handleTouchEndCapture}
        onTouchMoveCapture={handleTouchMoveCapture}
        onTouchStartCapture={handleTouchStartCapture}
        onWheelCapture={handleWheelCapture}
        className={cn(
          // The original rolling bar when the content is highly dynamic appears, will shrink the session view, resulting in the message and composer
          // Horizontal sliding; stable reserve gutter, The table and the phone Web The width of the shared rolling zone remains unchanged.
          // Only declaration overflow-y-auto It will allow the browser to calculate the horizon as auto, The broad content will be
          // The whole Conversation It supports the horizontal roll; the tables and the codes should be rolled by each of their internal containers.
          "min-h-0 flex-1 overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable] [--markdown-table-layout-left-inset:16px] [--markdown-table-layout-right-inset:16px] max-md:[--markdown-table-layout-left-inset:8px] max-md:[--markdown-table-layout-right-inset:8px]",
          // Conversation turn map covered timeline The left side 48px; The tables are rolled if you still press
          // Normal 16px With the borrowing, there will be 32px falling turn map At the bottom, the full occupation must be counted to the left border.
          turnNavigatorQueryRowIds.size >= 2 &&
            "@min-[864px]/conversation:[--markdown-table-layout-left-inset:48px]",
        )}
      >
        <div
          className={cn(
            // The fixed height breakpoint will leave a greeting when the window crosses the critical value and composer The whole group moves.
            // The top is high in the view door, and the position of the input box is no longer highly affected by the recommended list below;
            // When space is not sufficient, the top can be cut down to the bottom line, and the bottom continues to dissolve naturally with the content.
            responsiveCenteredEmptyLayout
              ? // The dynamic change of the original window lower boundary will turn the content in a line of feedback to the window, producing obstacles;
                // The container retains the minimum altitude, by the external layer timeline United accepting the level of the flow content below the limit.
                "flex min-h-full flex-col items-center px-4 before:block before:min-h-[52px] before:w-full before:shrink before:basis-[29dvh] before:content-[''] after:block after:min-h-4 after:w-full after:flex-1 after:content-['']"
              : centeredEmptyLayout
                ? "flex min-h-full flex-col items-center justify-center px-4 py-4"
                : "flex min-h-full flex-col",
          )}
          // session Cut to draft The time is high, Chrome They will put the tree in
          // sticky composer Choose the original scroll anchor, and covered back layout/RAF Restore the value.
          // V4 have taken over prepend, Subscription and memory spinning points; in line with other virtual lists, the spinning points candidates should be banned from the content subtrain.
          style={{ overflowAnchor: "none" }}
        >
          {renderUnits.length === 0 && !headerSlot ? (centeredEmptyLayout && compactEmptyStateWithDock ? null : (
            <div
              className={cn(
                centeredEmptyLayout
                  ? "flex w-full max-w-2xl shrink-0 items-center justify-center"
                  : "min-h-0 flex-1",
                !centeredEmptyLayout && summaryPanelInlineOffsetClassName,
              )}
            >
              {emptyState}
            </div>
          )) : (
            <div
              ref={messageLayerRef}
              data-v4-timeline-message-layer="true"
              className="relative w-full flex-1 [mask-repeat:no-repeat] [-webkit-mask-repeat:no-repeat]"
            >
              {/*
               * headerSlot must fall in mask In the message layer, and apply the same width class as the real-time message list:
               * It will be more broad than the original text, and from sticky composer from the bottom.
               */}
              {headerSlot ? (
                <div
                  ref={headerSlotRef}
                  data-v4-timeline-header-slot="true"
                  data-v4-timeline-content-column="true"
                  className={cn(
                    "relative mx-auto w-full shrink-0",
                    contentWidthClassName,
                    summaryPanelInlineOffsetClassName,
                  )}
                >
                  {headerSlot}
                </div>
              ) : null}
              <div
                ref={virtualHistoryRef}
                data-v4-timeline-virtual-history="true"
                data-v4-timeline-content-column="true"
                className={cn(
                  // The default (< 1280px)transition width/max-width/transform, let w-full ↔ max-w-4xl
                  // The medium width shift smooth;≥1280px The plumbing of the plumbing ( max-w-6xl + 168px to the left)
                  // using @min-[1280px] The drop is only a transition transform, Avoid large-scale jumping overlaping.
                  "relative mx-auto w-full shrink-0 transition-[width,max-width,transform] duration-150 ease-out @min-[1280px]/conversation:transition-[transform]",
                  contentWidthClassName,
                  summaryPanelInlineOffsetClassName,
                )}
                style={{
                  height: newestFirst ? 0 : totalSize,
                  ...(newestFirst ? {} : { contain: "layout style size" as const }),
                }}
              >
                {(newestFirst ? [] : virtualRows).map((virtualRow) => {
                  const unit = virtualizedUnits[virtualRow.index];
                  if (!unit) return null;
                  return (
                    <div
                      key={`${virtualRow.key}:${rowContext.logEpoch ?? ""}`}
                      ref={virtualizer.measureElement}
                      data-index={virtualRow.index}
                      data-v4-turn-unit="true"
                      data-turn-id={unit.turnId}
                      // virtual history Subjects passed absolute Location, Father’s Class padding Not to reduce
                      // Their containing block; The internal response range must fall turn wrapper of itself.
                      className="absolute left-0 top-0 w-full"
                      style={{
                        transform: `translateY(${virtualRow.start - headerSlotHeight}px)`,
                        contain: "layout style",
                      }}
                    >
                      <ConversationTurnGroup
                        unit={unit}
                        laterTurns={laterTurnsByTurnId.get(unit.turnId)}
                        apiRetry={null}
                        context={rowContext}
                        onFork={onFork}
                        onRetry={onRetry}
                        onFeedbackChange={onFeedbackChange}
                        onTeachDotFeedback={onTeachDotFeedback}
                        dotProfileId={dotProfileId}
                        onEdit={onEdit}
                      />
                    </div>
                  );
                })}
              </div>
              {liveUnit !== null && liveUnitIndex !== null ? (
                <div
                  key={`${liveUnit.key}:${rowContext.logEpoch ?? ""}`}
                  ref={liveTailRef}
                  data-index={liveUnitIndex}
                  data-v4-timeline-live-tail="true"
                  data-v4-running-live-tail={liveUnit.isRunning ? "true" : undefined}
                  data-v4-turn-unit="true"
                  data-turn-id={liveUnit.turnId}
                  data-v4-timeline-content-column="true"
                  className={cn(
                    // ≥1280px The panel leaves the position down to only transition transform, Avoid large-scale jumping overlaping.
                    "relative mx-auto w-full shrink-0 transition-[width,max-width,transform] duration-150 ease-out @min-[1280px]/conversation:transition-[transform]",
                    contentWidthClassName,
                    summaryPanelInlineOffsetClassName,
                  )}
                >
                  <ConversationTurnGroup
                    unit={liveUnit}
                    laterTurns={laterTurnsByTurnId.get(liveUnit.turnId)}
                    apiRetry={liveUnit.isRunning ? apiRetry : null}
                    context={rowContext}
                    onFork={onFork}
                    onRetry={onRetry}
                    onFeedbackChange={onFeedbackChange}
                    onTeachDotFeedback={onTeachDotFeedback}
                    dotProfileId={dotProfileId}
                    onEdit={onEdit}
                  />
                </div>
              ) : null}
              {newestFirst ? (
                <div
                  data-v4-timeline-reversed-history="true"
                  data-v4-timeline-content-column="true"
                  className={cn("relative mx-auto w-full shrink-0", contentWidthClassName, summaryPanelInlineOffsetClassName)}
                >
                  {[...virtualizedUnits].reverse().map((unit) => (
                    <div key={`${unit.key}:${rowContext.logEpoch ?? ""}`} data-v4-turn-unit="true" data-turn-id={unit.turnId}>
                      <ConversationTurnGroup
                        unit={unit}
                        laterTurns={laterTurnsByTurnId.get(unit.turnId)}
                        apiRetry={null}
                        context={rowContext}
                        onFork={onFork}
                        onRetry={onRetry}
                        onFeedbackChange={onFeedbackChange}
                        onTeachDotFeedback={onTeachDotFeedback}
                        dotProfileId={dotProfileId}
                        onEdit={onEdit}
                      />
                    </div>
                  ))}
                </div>
              ) : null}
              {pendingGuides.length > 0 ? (
                <div
                  data-v4-timeline-content-column="true"
                  className={cn(
                    "relative mx-auto w-full shrink-0",
                    contentWidthClassName,
                    summaryPanelInlineOffsetClassName,
                  )}
                >
                  <ConversationPendingGuideList
                    context={rowContext}
                    items={pendingGuides}
                    turnId={
                      liveUnit?.turnId ??
                      rows.at(-1)?.productTurnId ??
                      rows.at(-1)?.turnId ??
                      "pending-guide"
                    }
                  />
                </div>
              ) : null}
              <McpBridgeVerbatimMessages
                context={rowContext}
                className={cn("relative mx-auto w-full shrink-0", contentWidthClassName, summaryPanelInlineOffsetClassName)}
              />
            </div>
          )}
          {bottomDock ? (
            <div
              ref={composerDockRef}
              data-v4-composer-dock="true"
              className={cn(
                // sticky dock is z-20 The full-length transparency layer, the past will cover z-10 rail
                // in composer The left side keeps the inside button. the outer shell does not receive the event, only allow the actual content column to return to life.
                "pointer-events-none z-20 flex w-full justify-center",
                responsiveCenteredEmptyLayout
                  ? "mt-3 shrink-0"
                  : centeredEmptyLayout
                    ? "shrink-0"
                    : "sticky bottom-0",
              )}
            >
              <div
                data-v4-composer-dock-content="true"
                className={cn(
                  // same virtual history/live tail, Restore the width transition to avoid hard jumping.
                  // ≥1280px The panel leaves the position down to only transition transform, Avoid large-scale jumping overlaping.
                  "pointer-events-auto relative z-10 w-full shrink-0 transition-[width,max-width,transform] duration-150 ease-out @min-[1280px]/conversation:transition-[transform]",
                  contentWidthClassName,
                  !centeredEmptyLayout && "px-4 pb-7",
                  !centeredEmptyLayout && summaryPanelInlineOffsetClassName,
                )}
              >
                <div data-v4-back-to-bottom-anchor="composer-dock" className="relative">
                  {backToBottomVisible && !newestFirst ? (
                    <ConversationBackToBottomButton
                      // Under the screen composer It belongs to the rolling eye sticky dock; The button is hanging
                      // timeline The external absolute bottom, It is relative to the whole pane falling input below .
                      //
                      // The bulk button takes its own location;`pointer-events-auto` to retain:
                      // It is"The button is moving"The only asserted contract.
                      className="pointer-events-auto absolute bottom-full left-1/2 z-30 mb-2 -translate-x-1/2 shadow-sm"
                      label={intl.formatMessage({ id: "chat.scrollToBottom" })}
                      onClick={handleBackToBottom}
                    />
                  ) : null}
                  {bottomDock}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </div>
      {backToBottomVisible && !newestFirst && !bottomDock ? (
        <ConversationBackToBottomButton
          className="absolute bottom-3 left-1/2 -translate-x-1/2 shadow-sm"
          label={intl.formatMessage({ id: "chat.scrollToBottom" })}
          onClick={handleBackToBottom}
        />
      ) : null}
    </div>
    </InteractiveAnswerStateProvider>
    </TaskRowsProvider>
    </SharedTooltipProvider>
    </AnswerCardRevisionContext.Provider>
  );
}

export const ConversationTimeline = memo(ConversationTimelineImpl);
