/**
 * Full screen for an MCP App pane (specs/mcp-apps.md, "Stateful interactions and negotiated
 * capabilities", row 1538). The pane's root element is shown in the document's top layer (a manual
 * popover), so no ancestor's stacking context, transform or overflow of the side pane can paint
 * over it or clip it, and the `<webview>` is never moved in the DOM (moving it would reload the
 * app). The pane marks itself `app-region: no-drag`, so the window's drag strip cannot swallow
 * clicks on Orvlet's Exit full screen. Because the top layer is above every Orvlet dialog, full
 * screen ends as soon as any Orvlet confirmation opens. Escape exits when focus is in Orvlet (a
 * focused app keeps its own keys; Exit full screen is always visible).
 */
import { useEffect, useLayoutEffect, type RefObject } from "react";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import type { McpAppFullscreenExitReason } from "./mcpAppBridge.js";

/** The popover API, which a test DOM may lack. */
type TopLayerElement = Omit<HTMLElement, "showPopover" | "hidePopover"> & {
  showPopover?: () => void;
  hidePopover?: () => void;
};

function isShownInTopLayer(element: TopLayerElement): boolean {
  try {
    return element.matches(":popover-open");
  } catch {
    return false;
  }
}

export function useMcpAppFullscreenLayer(
  rootRef: RefObject<HTMLElement | null>,
  displayMode: "inline" | "fullscreen",
  exitFullscreen: (reason: McpAppFullscreenExitReason) => void,
): void {
  // The attribute and the top-layer call change in one synchronous step: a `popover` element that
  // is not shown is `display: none`, which must never be rendered.
  useLayoutEffect(() => {
    const element = rootRef.current as TopLayerElement | null;
    if (!element || displayMode !== "fullscreen") return;
    if (typeof element.showPopover !== "function") return; // No top layer (tests): fixed only.
    element.setAttribute("popover", "manual");
    try {
      element.showPopover();
    } catch {
      element.removeAttribute("popover");
      return;
    }
    return () => {
      if (isShownInTopLayer(element)) element.hidePopover?.();
      element.removeAttribute("popover");
    };
  }, [displayMode, rootRef]);

  useEffect(() => {
    if (displayMode !== "fullscreen") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") exitFullscreen("user");
    };
    window.addEventListener("keydown", onKey);
    // Any Orvlet confirmation (an open-link or tool-call question, another pane's prompt) would be
    // hidden under the top layer: full screen ends first.
    if (useConfirmDialogStore.getState().pendingRequest) exitFullscreen("prompt");
    const unsubscribe = useConfirmDialogStore.subscribe((state) => {
      if (state.pendingRequest) exitFullscreen("prompt");
    });
    return () => {
      window.removeEventListener("keydown", onKey);
      unsubscribe();
    };
  }, [displayMode, exitFullscreen]);
}
