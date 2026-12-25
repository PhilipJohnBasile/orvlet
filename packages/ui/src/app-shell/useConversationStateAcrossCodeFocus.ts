import { useLayoutEffect, useRef } from "react";

/** How long after the conversation returns a layout pass may still clamp its scroll offsets. */
const RESTORE_WINDOW_MS = 600;

/**
 * Row 1609 (specs/editor-workspace.md, "Chat and Code"): Code focus hides the conversation column (laid out
 * invisibly at the width published here, see styles.css) and makes it inert, which drops its focus and can
 * still move scroll offsets. This keeps the user's place: it remembers the last scroll offset of each scrolled element and the
 * last focused element in the conversation while it is shown, and when the conversation is shown
 * again it restores those offsets (re-applied for a short window while the timeline re-lays out,
 * unless the user scrolls) and returns focus if it was in the conversation and is now nowhere.
 * Presentation only: no state leaves the DOM elements it belongs to.
 */
export function useConversationStateAcrossCodeFocus(groupId: string, focusSidePane: boolean): void {
  const offsets = useRef(new Map<Element, number>());
  const focused = useRef<HTMLElement | null>(null);
  const hidden = useRef(focusSidePane);

  useLayoutEffect(() => {
    const column = document.getElementById(groupId)?.querySelector<HTMLElement>('[data-panel][id="conversation-column"]');
    if (!column) return;
    const onScroll = (event: Event) => {
      if (hidden.current || !(event.target instanceof Element)) return;
      offsets.current.set(event.target, event.target.scrollTop);
    };
    const onFocusIn = (event: FocusEvent) => {
      if (!hidden.current && event.target instanceof HTMLElement) focused.current = event.target;
    };
    const onFocusOut = (event: FocusEvent) => {
      // Focus moved to another element outside the conversation: the user left it. A null target
      // (the column turning inert, or the window losing focus) keeps the memory.
      if (hidden.current) return;
      const next = event.relatedTarget;
      if (next instanceof Node && !column.contains(next)) focused.current = null;
    };
    // While shown, publish the column's width; Code focus lays the hidden column out at it (styles.css).
    const publishWidth = () => {
      if (!hidden.current && column.clientWidth > 0) {
        column.style.setProperty("--workspace-conversation-hidden-width", `${column.clientWidth}px`);
      }
    };
    publishWidth();
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(publishWidth);
    resize?.observe(column);
    column.addEventListener("scroll", onScroll, true);
    column.addEventListener("focusin", onFocusIn);
    column.addEventListener("focusout", onFocusOut);
    return () => {
      resize?.disconnect();
      column.removeEventListener("scroll", onScroll, true);
      column.removeEventListener("focusin", onFocusIn);
      column.removeEventListener("focusout", onFocusOut);
    };
  }, [groupId]);

  useLayoutEffect(() => {
    const wasHidden = hidden.current;
    hidden.current = focusSidePane;
    if (focusSidePane || !wasHidden) return;
    const saved = [...offsets.current].filter(([element]) => element.isConnected);
    let userScrolled = false;
    const markUser = () => {
      userScrolled = true;
    };
    const restore = () => {
      if (userScrolled) return;
      for (const [element, top] of saved) {
        if (Math.abs(element.scrollTop - top) > 1) element.scrollTop = top;
      }
    };
    restore();
    const target = focused.current;
    if (target?.isConnected && (document.activeElement === null || document.activeElement === document.body)) {
      target.focus({ preventScroll: true });
    }
    window.addEventListener("wheel", markUser, { capture: true, passive: true });
    window.addEventListener("pointerdown", markUser, true);
    window.addEventListener("keydown", markUser, true);
    let frame = requestAnimationFrame(function again() {
      restore();
      frame = requestAnimationFrame(again);
    });
    const stop = window.setTimeout(() => {
      cancelAnimationFrame(frame);
      restore();
      window.removeEventListener("wheel", markUser, true);
      window.removeEventListener("pointerdown", markUser, true);
      window.removeEventListener("keydown", markUser, true);
    }, RESTORE_WINDOW_MS);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(stop);
      window.removeEventListener("wheel", markUser, true);
      window.removeEventListener("pointerdown", markUser, true);
      window.removeEventListener("keydown", markUser, true);
    };
  }, [focusSidePane]);
}
