// Left padding for the leftmost bar of a window whose sidebar is hidden, so the traffic lights and the
// floating top-left control cluster (sidebar toggle, back, forward, notification center + unread badge,
// active indicators, and new-task button) never cover it (specs/side-pane-layout.md, "Window controls").
// DesktopTopOverlay writes `--desktop-top-overlay-inset` from its measured width; the rem fallbacks
// reserve enough space for the full 5-button cluster with a badge when DOM layout has not measured yet.
export const DESKTOP_TOP_OVERLAY_INSET_VAR = "--desktop-top-overlay-inset";

export function windowControlsPaddingClass(input: { isMacDesktop?: boolean; isMacFullscreen?: boolean }): string {
  return input.isMacDesktop && !input.isMacFullscreen
    ? "pl-[var(--desktop-top-overlay-inset,18.5rem)]"
    : "pl-[var(--desktop-top-overlay-inset,13.5rem)]";
}

/** Which bar is leftmost: the side pane's (docked left and open) or the conversation header. */
export function windowControlsInsetTarget(input: {
  isSidebarVisible: boolean;
  sidePaneDock: "left" | "right";
  isSidePaneVisible: boolean;
}): "none" | "side-pane" | "header" {
  if (input.isSidebarVisible) return "none";
  return input.sidePaneDock === "left" && input.isSidePaneVisible ? "side-pane" : "header";
}
