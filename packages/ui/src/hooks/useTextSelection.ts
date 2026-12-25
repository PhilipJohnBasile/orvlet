import { useCallback, useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import { isSelectionKeyDown, observeDocumentSelectAll, selectionWithinOneTree, trackKeyboardRange } from "@/lib/selectionRangeContent.js";
import { useOverlayPortalContainer } from "@/components/ui/overlay-portal-container.js";

/**
 * Unified mouse, keyboard, and touch selection listener; old selections never leak across scope changes.
 * Keeps active selections alive across streaming scroll events and container resizes while preserving
 * popout-window document/window ownership via `useOverlayPortalContainer`.
 */
export function useTextSelection<T>({
  rootRef,
  enabled,
  inspect,
  scopeKey,
  observeSelectionChange = false,
  repositionOnScroll = true,
}: {
  rootRef: RefObject<HTMLDivElement | null>;
  enabled: boolean;
  inspect: () => T | null;
  scopeKey: unknown;
  observeSelectionChange?: boolean;
  /**
   * When true (default), scrolling or container resizing re-inspects and repositions the active
   * selection instead of dismissing it so streaming auto-scroll does not close the floating toolbar.
   * Returning null from `inspect` hides the toolbar when the selection scrolls out of view.
   */
  repositionOnScroll?: boolean;
}) {
  const [snapshot, setSnapshot] = useState<{ scopeKey: unknown; value: T } | null>(null);
  const frameRef = useRef<{ view: Window; id: number } | null>(null);
  // Tracks explicit user dismissal (Escape or toolbar action). Closing hides the floating overlay
  // without clearing the DOM selection; while dismissed, subsequent scroll or ResizeObserver events
  // must not reopen the overlay until the user interacts with the selection again or collapses it.
  const dismissedRef = useRef(false);
  // Changes when the root's side pane pops out or docks, so listeners follow it to the document
  // and window that now own it (specs/side-pane-popout-v153-row-1390.md).
  const overlayContainer = useOverlayPortalContainer();
  const cancelFrame = useCallback(() => {
    const frame = frameRef.current;
    frameRef.current = null;
    if (frame) frame.view.cancelAnimationFrame(frame.id);
  }, []);
  const hide = useCallback(() => {
    cancelFrame();
    setSnapshot(null);
  }, [cancelFrame]);
  const close = useCallback(() => {
    dismissedRef.current = true;
    hide();
  }, [hide]);
  const dismissOnEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    // The focused session handles unconsumed Escape at the window to stop a run.
    if (enabled && snapshot && snapshot.scopeKey === scopeKey && !dismissedRef.current) {
      event.preventDefault();
    }
    close();
  });
  useEffect(() => {
    dismissedRef.current = false;
    hide();
    const root = rootRef.current;
    if (!root || !enabled) return;
    const ownerDocument = root.ownerDocument;
    const view = ownerDocument.defaultView ?? window;
    const schedule = (rangeChanged?: () => boolean) => {
      cancelFrame();
      const id = view.requestAnimationFrame(() => {
        frameRef.current = null;
        if (rangeChanged) {
          if (!rangeChanged()) return;
          dismissedRef.current = false;
        }
        const value = inspect();
        setSnapshot(value ? { scopeKey, value } : null);
      });
      frameRef.current = { view, id };
    };
    /** User initiated or adjusted a selection: clear dismissal and evaluate the new selection. */
    const onUserSelect = () => {
      dismissedRef.current = false;
      schedule();
    };
    /** Layout or scroll changed: reposition active overlays, but never reopen a dismissed one. */
    const reposition = () => {
      if (!dismissedRef.current) schedule();
    };
    const onKeyDown = (event: KeyboardEvent) => dismissOnEscape(event);
    const onRangeKey = (event: KeyboardEvent) => {
      if (isSelectionKeyDown(event)) schedule(trackKeyboardRange(ownerDocument));
    };
    const stopSelectAll = observeDocumentSelectAll(ownerDocument, () => schedule(trackKeyboardRange(ownerDocument)));
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    const onOutsidePointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (!target || root.contains(target)) return;
      // Node type checks avoid `instanceof` across popped-out child window realms.
      const element = target.nodeType === 1 ? (target as Element) : target.parentElement;
      if (element?.closest?.('[data-conversation-selection-tooltip="true"]')) return;
      close();
    };
    const onSelection = () => {
      const selection = ownerDocument.getSelection();
      if (!selection || (selection.isCollapsed && !selectionWithinOneTree(selection))) {
        dismissedRef.current = false;
        hide();
      } else if (observeSelectionChange) {
        onUserSelect();
      }
    };
    const onScroll = repositionOnScroll ? reposition : hide;
    root.addEventListener("mouseup", onUserSelect);
    root.addEventListener("touchend", onUserSelect, { passive: true });
    ownerDocument.addEventListener("keydown", onKeyDown, true);
    ownerDocument.addEventListener("keydown", onRangeKey);
    ownerDocument.addEventListener("keyup", onKeyUp);
    ownerDocument.addEventListener("pointerdown", onOutsidePointerDown, true);
    ownerDocument.addEventListener("mousedown", onOutsidePointerDown, true);
    ownerDocument.addEventListener("selectionchange", onSelection);
    root.addEventListener("scroll", onScroll, { passive: true, capture: true });
    view.addEventListener("resize", hide);
    const ResizeObserverImpl =
      (view as Window & { ResizeObserver?: typeof ResizeObserver }).ResizeObserver ??
      globalThis.ResizeObserver;
    const resizeObserver =
      repositionOnScroll && typeof ResizeObserverImpl !== "undefined"
        ? new ResizeObserverImpl(reposition)
        : null;
    resizeObserver?.observe(root);
    return () => {
      resizeObserver?.disconnect();
      cancelFrame();
      root.removeEventListener("mouseup", onUserSelect);
      root.removeEventListener("touchend", onUserSelect);
      stopSelectAll();
      ownerDocument.removeEventListener("keydown", onKeyDown, true);
      ownerDocument.removeEventListener("keydown", onRangeKey);
      ownerDocument.removeEventListener("keyup", onKeyUp);
      ownerDocument.removeEventListener("pointerdown", onOutsidePointerDown, true);
      ownerDocument.removeEventListener("mousedown", onOutsidePointerDown, true);
      ownerDocument.removeEventListener("selectionchange", onSelection);
      root.removeEventListener("scroll", onScroll, true);
      view.removeEventListener("resize", hide);
    };
  }, [
    cancelFrame,
    close,
    enabled,
    hide,
    inspect,
    observeSelectionChange,
    overlayContainer,
    repositionOnScroll,
    rootRef,
    scopeKey,
  ]);
  return {
    state: enabled && snapshot && snapshot.scopeKey === scopeKey ? snapshot.value : null,
    close,
  };
}
