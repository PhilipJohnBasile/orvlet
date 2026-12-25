// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useInlineApprovalStore } from "@/store/inlineApprovalStore.js";
import { mayInlinePromptTakeFocus } from "@/v4/approvalPlacement.js";

const INLINE_FOCUS_GUARD_MS = 2000;
export const APPROVAL_ANCHOR_ATTRIBUTE = "data-approval-anchor";
const COMPOSER_ROOT_SELECTOR = "[data-testid='v4-composer'], form:has([data-testid='v4-composer-send'])";

function findAnchor(toolCallId: string): HTMLElement | null {
  if (typeof document === "undefined") return null;
  for (const element of document.querySelectorAll<HTMLElement>(`[${APPROVAL_ANCHOR_ATTRIBUTE}]`)) {
    if (element.getAttribute(APPROVAL_ANCHOR_ATTRIBUTE) === toolCallId) return element;
  }
  return null;
}

/**
 * Renders an approval or question under its tool call's header (row 2043) while that call is on screen, and
 * docked (as `children` in place) otherwise. An inline prompt never steals focus from the composer.
 */
export function InlineApprovalHost({
  toolCallId,
  sessionId,
  children,
}: {
  toolCallId: string | undefined;
  sessionId?: string;
  children: ReactNode;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(() =>
    toolCallId ? findAnchor(toolCallId) : null,
  );
  const [visible, setVisible] = useState(true);
  const previousActive = useRef<Element | null>(
    typeof document === "undefined" ? null : document.activeElement,
  );

  useEffect(() => {
    if (!toolCallId) {
      setAnchor(null);
      return;
    }
    const current = findAnchor(toolCallId);
    setAnchor((previous) => (previous === current ? previous : current));
    if (!current) {
      // The row may mount after the interaction arrives: look again for a few frames.
      let frames = 0;
      let handle = 0;
      const retry = () => {
        const found = findAnchor(toolCallId);
        if (found) setAnchor(found);
        else if (++frames < 30) handle = requestAnimationFrame(retry);
      };
      handle = requestAnimationFrame(retry);
      return () => cancelAnimationFrame(handle);
    }
    return undefined;
  }, [toolCallId, anchor]);

  useEffect(() => {
    if (!anchor || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      const last = entries[entries.length - 1];
      if (last) setVisible(last.isIntersecting);
    });
    observer.observe(anchor);
    return () => observer.disconnect();
  }, [anchor]);

  const inline = Boolean(anchor && visible && anchor.isConnected);
  // While the prompt is inline the composer stays visible; it is hidden again when the prompt docks.
  // A layout effect: the composer re-renders before the browser repairs focus after it would have been hidden.
  useLayoutEffect(() => {
    if (!sessionId || !inline) return;
    useInlineApprovalStore.getState().setInline(sessionId, true);
    return () => useInlineApprovalStore.getState().setInline(sessionId, false);
  }, [inline, sessionId]);

  // Capture the focused element before the prompt mounts, then keep focus there while the prompt settles: its own
  // mount-time focus (several frames and timers) must not take it from the composer. A click or key the person
  // makes after that moves focus into the prompt as usual.
  useLayoutEffect(() => {
    if (!inline || !anchor) return;
    const before = previousActive.current;
    const composer = document.querySelector(COMPOSER_ROOT_SELECTOR);
    if (!before || mayInlinePromptTakeFocus(before, composer) || !(before instanceof HTMLElement)) return;
    const keep = (event: FocusEvent) => {
      if (event.target instanceof Node && anchor.contains(event.target) && before.isConnected) {
        before.focus({ preventScroll: true });
      }
    };
    const release = () => {
      document.removeEventListener("focusin", keep, true);
      document.removeEventListener("pointerdown", onPointerIntent, true);
      document.removeEventListener("mousedown", onPointerIntent, true);
      document.removeEventListener("keydown", onNavigationIntent, true);
    };
    const onPointerIntent = (event: Event) => {
      if (event.target instanceof Node && anchor.contains(event.target)) release();
    };
    const onNavigationIntent = (event: KeyboardEvent) => {
      if ((event.key === "Tab" || event.key === "F6") && !event.repeat && !event.altKey && !event.ctrlKey && !event.metaKey) release();
    };
    // Release before the browser's default focus action; otherwise a real click into the
    // answer field is redirected to the composer just like mount-time autofocus.
    document.addEventListener("focusin", keep, true);
    document.addEventListener("pointerdown", onPointerIntent, true);
    document.addEventListener("mousedown", onPointerIntent, true);
    document.addEventListener("keydown", onNavigationIntent, true);
    const stop = window.setTimeout(release, INLINE_FOCUS_GUARD_MS);
    if (anchor.contains(document.activeElement)) before.focus({ preventScroll: true });
    return () => {
      window.clearTimeout(stop);
      release();
    };
  }, [inline, anchor]);

  return inline && anchor ? createPortal(children, anchor) : <>{children}</>;
}
