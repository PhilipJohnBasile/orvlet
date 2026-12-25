import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PanelImperativeHandle } from "react-resizable-panels";

const PANEL_FLEX_GROW_TRANSITION_CLASSES = ["transition-[flex-grow]", "duration-200", "ease-out"];
const PANEL_FLEX_GROW_TRANSITION_FALLBACK_MS = 240;

function enablePanelFlexGrowTransition(panelElement: HTMLElement): () => void {
  panelElement.classList.add(...PANEL_FLEX_GROW_TRANSITION_CLASSES);

  let finished = false;
  let fallbackTimer = 0;

  const finish = () => {
    if (finished) {
      return;
    }
    finished = true;
    panelElement.removeEventListener("transitionend", handleTransitionEnd);
    if (fallbackTimer) {
      window.clearTimeout(fallbackTimer);
    }
    panelElement.classList.remove(...PANEL_FLEX_GROW_TRANSITION_CLASSES);
  };

  const handleTransitionEnd = (event: TransitionEvent) => {
    if (event.target === panelElement && event.propertyName === "flex-grow") {
      finish();
    }
  };

  panelElement.addEventListener("transitionend", handleTransitionEnd);
  fallbackTimer = window.setTimeout(finish, PANEL_FLEX_GROW_TRANSITION_FALLBACK_MS);

  return finish;
}

export function useAnimatedResizablePanel({
  open,
  expandedSize,
  rememberExpandedSize = false,
  resizeOnInitialVisibleMount = true,
  closeInstantly = false,
}: {
  open: boolean;
  /** A size, or a resolver read when the panel opens (null keeps the panel's own expand). */
  expandedSize?: string | (() => string | null);
  rememberExpandedSize?: boolean;
  resizeOnInitialVisibleMount?: boolean;
  /**
   * Read in the render where `open` turns false: collapse before that commit paints and without
   * the size transition. For closes the user did not ask for as a pane close (leaving Code focus
   * with the side pane closed): animating them painted the panel back at its saved size for one
   * frame and then slid it shut, a snap plus a slide (row 1609).
   */
  closeInstantly?: boolean;
}) {
  const panelRef = useRef<PanelImperativeHandle | null>(null);
  const panelElementRef = useRef<HTMLDivElement | null>(null);
  const expandedSizeRef = useRef<string | (() => string | null) | undefined>(expandedSize);
  const hasHandledVisibilityRef = useRef(false);
  const [isVisible, setIsVisible] = useState(open);
  const [previousOpen, setPreviousOpen] = useState(open);
  const [instantClose, setInstantClose] = useState(false);
  const instantCloseHandledRef = useRef(false);

  // Visibility follows `open` in the same commit. Deferring it to the next
  // animation frame painted one intermediate frame whenever a synchronous
  // layout change rode the same commit (Code focus hiding the conversation,
  // a dock flip): the workspace showed neither surface, then the panel
  // snapped in. Adjusting during render re-renders before commit, so the
  // first painted frame is already the opening one; the imperative resize
  // below still runs after paint, preserving the size transition.
  if (open !== previousOpen) {
    setPreviousOpen(open);
    setIsVisible(open);
    setInstantClose(!open && closeInstantly);
  }

  // An instant close collapses in the layout phase of the closing commit, so the first painted
  // frame already has the collapsed layout (react-resizable-panels re-renders synchronously).
  useLayoutEffect(() => {
    instantCloseHandledRef.current = false;
    const panel = panelRef.current;
    if (!panel || isVisible || !instantClose || !hasHandledVisibilityRef.current) {
      return;
    }
    if (rememberExpandedSize) {
      const currentSize = panel.getSize().asPercentage;
      if (Number.isFinite(currentSize) && currentSize > 0) {
        expandedSizeRef.current = `${currentSize}%`;
      }
    }
    panel.collapse();
    instantCloseHandledRef.current = true;
  }, [instantClose, isVisible, rememberExpandedSize]);

  useEffect(() => {
    expandedSizeRef.current = expandedSize;
  }, [expandedSize]);

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) {
      return;
    }
    const panelElement = panelElementRef.current;
    if (instantCloseHandledRef.current) {
      return;
    }

    if (!hasHandledVisibilityRef.current) {
      hasHandledVisibilityRef.current = true;
      if (isVisible && !resizeOnInitialVisibleMount) {
        // The sidebar's PanelGroup persists width through layoutId.
        // Visible for the first time; if you resize here again, the default value will overwrite the width the user last dragged and saved.
        return;
      }
    }

    // Before the flex-grow transition, always keep data-panel set while the window is actually shrinking
    // react-resizable-panels' ResizeObserver reports a series of intermediate sizes, which triggers many
    // layout store updates and React commits. Only briefly enable the size transition when the panel is picked up,
    // avoiding the animated link being expanded on ordinary window resize.
    const cleanupTransition = panelElement
      ? enablePanelFlexGrowTransition(panelElement)
      : undefined;

    // When the panel is first mounted, react-resizable-panels registers its constraints inside an effect.
    // If we collapse/expand in the same frame, it may run before the constraint registration completes, triggering
    // a "Panel constraints not found" error. This delay ensures the panel registers first before the animation command runs.
    const rafId = window.requestAnimationFrame(() => {
      if (isVisible) {
        const expanded = expandedSizeRef.current;
        const nextExpandedSize = typeof expanded === "function" ? expanded() : expanded;
        if (nextExpandedSize) {
          panel.resize(nextExpandedSize);
          return;
        }
        panel.expand();
        return;
      }
      if (rememberExpandedSize) {
        const currentSize = panel.getSize().asPercentage;
        if (Number.isFinite(currentSize) && currentSize > 0) {
          expandedSizeRef.current = `${currentSize}%`;
        }
      }
      panel.collapse();
    });

    return () => {
      window.cancelAnimationFrame(rafId);
      cleanupTransition?.();
    };
  }, [isVisible, rememberExpandedSize, resizeOnInitialVisibleMount]);

  return {
    panelRef,
    panelElementRef,
    isVisible,
  };
}
