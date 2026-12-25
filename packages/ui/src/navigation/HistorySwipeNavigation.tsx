// Tab/task back-forward navigation supporting ⌘[/⌘], mouse side buttons, and two-finger overscroll (Wave 11E #20).
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";
import { useTabStore, useTabStoreApi } from "@/store/TabStoreProvider.js";
import { isWorkspaceTab } from "@/store/tabStore.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import {
  canNavigateBack,
  canNavigateForward,
  createNavigationHistory,
  pushNavigationHistory,
  stepNavigationHistory,
  type NavigationHistoryEntry,
  type NavigationHistoryState,
} from "@/navigation/navigationHistoryModel.js";

const SWIPE_THRESHOLD_PX = 140;

function isHorizontallyScrollableTarget(target: EventTarget | null, deltaX: number): boolean {
  let node = target instanceof HTMLElement ? target : null;
  while (node && node !== document.body) {
    if (node.scrollWidth > node.clientWidth + 2) {
      const style = window.getComputedStyle(node);
      if (style.overflowX === "auto" || style.overflowX === "scroll") {
        if (deltaX < 0 && node.scrollLeft > 0) return true;
        if (deltaX > 0 && node.scrollLeft + node.clientWidth < node.scrollWidth - 1) return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

function HistorySwipeNavigationImpl() {
  const tabStoreApi = useTabStoreApi();
  const activeTabId = useTabStore((state) => state.activeTabId);
  const activeWorkspaceTab = useTabStore((state) => {
    const active = state.tabs.find((tab) => tab.id === state.activeTabId);
    return active && isWorkspaceTab(active) ? active : null;
  });
  const activeTaskId = useOrvletSessionStore((state) => {
    if (!activeWorkspaceTab) return null;
    return state.getWorkspaceState(
      activeWorkspaceTab.workspacePath,
      activeWorkspaceTab.workspaceIdentity,
    ).activeTaskId;
  });

  const historyRef = useRef<NavigationHistoryState>(createNavigationHistory());
  const restoringRef = useRef(false);
  const swipeAccumRef = useRef(0);
  const swipeResetTimerRef = useRef<number | null>(null);
  const [swipeIndicator, setSwipeIndicator] = useState<{
    direction: "back" | "forward";
    progress: number;
  } | null>(null);

  useEffect(() => {
    if (!activeTabId) return;
    if (restoringRef.current) {
      restoringRef.current = false;
      return;
    }
    const entry: NavigationHistoryEntry = { tabId: activeTabId, taskId: activeTaskId };
    historyRef.current = pushNavigationHistory(historyRef.current, entry);
  }, [activeTabId, activeTaskId]);

  const navigate = useCallback(
    (direction: "back" | "forward") => {
      const { state, target } = stepNavigationHistory(historyRef.current, direction);
      if (!target) return false;
      const store = tabStoreApi.getState();
      const targetTab = store.tabs.find((tab) => tab.id === target.tabId);
      if (!targetTab) return false;

      historyRef.current = state;
      restoringRef.current = true;
      store.activateTab(target.tabId);
      if (isWorkspaceTab(targetTab)) {
        useOrvletSessionStore
          .getState()
          .setActiveTaskId(targetTab.workspacePath, target.taskId, targetTab.workspaceIdentity);
      }
      return true;
    },
    [tabStoreApi],
  );

  useEffect(() => {
    const apple = isAppleKeyboardPlatform();

    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }

      if (apple && event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        if (event.key === "[") {
          if (navigate("back")) event.preventDefault();
        } else if (event.key === "]") {
          if (navigate("forward")) event.preventDefault();
        }
        return;
      }
      if (!apple && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        if (event.key === "ArrowLeft") {
          if (navigate("back")) event.preventDefault();
        } else if (event.key === "ArrowRight") {
          if (navigate("forward")) event.preventDefault();
        }
      }
    };

    const handleMouseUp = (event: MouseEvent) => {
      if (event.button === 3) {
        if (navigate("back")) event.preventDefault();
      } else if (event.button === 4) {
        if (navigate("forward")) event.preventDefault();
      }
    };

    const clearSwipe = () => {
      swipeAccumRef.current = 0;
      setSwipeIndicator(null);
      if (swipeResetTimerRef.current !== null) {
        window.clearTimeout(swipeResetTimerRef.current);
        swipeResetTimerRef.current = null;
      }
    };

    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) return;
      if (Math.abs(event.deltaX) < 6 || Math.abs(event.deltaX) <= Math.abs(event.deltaY) * 1.6) {
        return;
      }
      if (isHorizontallyScrollableTarget(event.target, event.deltaX)) return;

      const direction: "back" | "forward" = event.deltaX < 0 ? "back" : "forward";
      const available =
        direction === "back"
          ? canNavigateBack(historyRef.current)
          : canNavigateForward(historyRef.current);
      if (!available) return;

      if (
        (direction === "back" && swipeAccumRef.current > 0) ||
        (direction === "forward" && swipeAccumRef.current < 0)
      ) {
        swipeAccumRef.current = 0;
      }

      swipeAccumRef.current += event.deltaX;
      const progress = Math.min(1, Math.abs(swipeAccumRef.current) / SWIPE_THRESHOLD_PX);
      setSwipeIndicator({ direction, progress });

      if (swipeResetTimerRef.current !== null) {
        window.clearTimeout(swipeResetTimerRef.current);
      }
      if (progress >= 1) {
        navigate(direction);
        clearSwipe();
        return;
      }
      swipeResetTimerRef.current = window.setTimeout(clearSwipe, 220);
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("mouseup", handleMouseUp);
    window.addEventListener("wheel", handleWheel, { passive: true });
    return () => {
      clearSwipe();
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("mouseup", handleMouseUp);
      window.removeEventListener("wheel", handleWheel);
    };
  }, [navigate]);

  if (!swipeIndicator) return null;

  const isBack = swipeIndicator.direction === "back";
  const offsetPx = Math.round(swipeIndicator.progress * 18);

  return (
    <div
      aria-hidden="true"
      data-testid="history-swipe-indicator"
      data-direction={swipeIndicator.direction}
      className={cn(
        "pointer-events-none fixed top-1/2 z-[110] flex size-9 -translate-y-1/2 items-center justify-center rounded-full border border-border-hover bg-card/95 text-foreground shadow-md backdrop-blur-md transition-transform duration-75",
        isBack ? "left-2" : "right-2",
      )}
      style={{
        opacity: Math.max(0.25, swipeIndicator.progress),
        transform: `translate(${isBack ? offsetPx : -offsetPx}px, -50%)`,
      }}
    >
      {isBack ? <ChevronLeftIcon className="size-4" /> : <ChevronRightIcon className="size-4" />}
    </div>
  );
}

export const HistorySwipeNavigation = memo(HistorySwipeNavigationImpl);
