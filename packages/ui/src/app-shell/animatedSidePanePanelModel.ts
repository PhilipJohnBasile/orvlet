const MIN_PREVIEW_PANE_HEAVY_CONTENT_VISIBLE_INLINE_SIZE_PX = 96;

export type OpenTabLauncherItemId =
  | "selection-side-conversation"
  | "review"
  | "terminal"
  | "browser"
  | "run-debug"
  | "developer-tools";

export function resolveOpenTabLauncherItemIds({
  developerToolsEnabled,
  hasReviewTab,
  canOpenSelectionSideConversation = false,
  supportsEmbeddedBrowser = true,
  supportsRunDebug = false,
}: {
  /** The Run and Debug pane (local workspaces, specs/debug-workbench.md). */
  supportsRunDebug?: boolean;
  developerToolsEnabled: boolean;
  hasReviewTab: boolean;
  canOpenSelectionSideConversation?: boolean;
  supportsEmbeddedBrowser?: boolean;
}): OpenTabLauncherItemId[] {
  const itemIds: OpenTabLauncherItemId[] = [];

  if (canOpenSelectionSideConversation) {
    itemIds.push("selection-side-conversation");
  }

  if (!hasReviewTab) {
    itemIds.push("review");
  }

  itemIds.push("terminal");

  if (supportsEmbeddedBrowser) {
    itemIds.push("browser");
  }

  if (supportsRunDebug) {
    itemIds.push("run-debug");
  }

  if (developerToolsEnabled) {
    itemIds.push("developer-tools");
  }

  return itemIds;
}

export function shouldOfferSelectionSideConversation({
  activeTaskId,
}: {
  activeTaskId: string | null;
}): boolean {
  return Boolean(activeTaskId);
}

export function resolveAnimatedSidePanePanelLayout() {
  return {
    collapsedSize: "0px",
    defaultSize: "0px",
    maxSize: "65%",
    minSize: "240px",
    useResizablePanel: true,
  };
}

export function shouldRenderPreviewPaneHeavyContent({
  isActiveTab,
  isMediaPreview = false,
  isPdfPreview = false,
  isResizeSettling = false,
  isSidePaneVisible,
  hasRenderedHeavyContent = false,
  minVisibleInlineSizePx = MIN_PREVIEW_PANE_HEAVY_CONTENT_VISIBLE_INLINE_SIZE_PX,
  visibleInlineSizePx,
}: {
  isActiveTab: boolean;
  isMediaPreview?: boolean;
  isPdfPreview?: boolean;
  isResizeSettling?: boolean;
  isSidePaneVisible: boolean;
  /**
   * The tab already rendered its heavy body once. Reopening the pane (or
   * Code taking focus) animates its width up from zero; dropping the heavy
   * body below the width gate and remounting it a few frames later flashes
   * an empty preview and resets its scroll. The gate only defers heavy
   * content that has never rendered.
   */
  hasRenderedHeavyContent?: boolean;
  minVisibleInlineSizePx?: number;
  visibleInlineSizePx: number | null;
}) {
  if (!isSidePaneVisible || !isActiveTab) {
    return false;
  }

  if (isResizeSettling) {
    // Unmounting a native viewer resets PDF navigation or exits media fullscreen.
    return isMediaPreview || (isPdfPreview && hasRenderedHeavyContent);
  }

  if (visibleInlineSizePx === null) {
    return true;
  }

  if (hasRenderedHeavyContent) {
    return true;
  }

  return visibleInlineSizePx >= minVisibleInlineSizePx;
}

/**
 * Content-width lock for a side pane that becomes visible (row 1609). The lock keeps the pane's
 * content at its final width while the panel slides open; a panel that is already at least that
 * wide when it becomes visible (Code focus shows it full width in one frame) gets no lock, or its
 * content would paint at the Chat width with the window frame showing beside it.
 */
export function resolveOpeningContentLockWidthPx({
  openingPanelWidthPx,
  lockWidthPx,
}: {
  openingPanelWidthPx: number;
  lockWidthPx: number | null;
}): number | null {
  if (lockWidthPx === null) return null;
  return openingPanelWidthPx >= lockWidthPx ? null : lockWidthPx;
}
