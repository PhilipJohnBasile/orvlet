import type { BrowserViewScreenshotSurfacePreparePayload } from "@orvlet/shared";
import type { CSSProperties } from "react";
import { UnifiedBrowserView } from "@/browser-use/UnifiedBrowserView.js";
import { cn } from "@/components/lib/utils.js";
import { TabsContent } from "@/components/ui/tabs.js";
import { TakeoverBrowserStrip } from "@/takeover/TakeoverBrowserStrip.js";
import type { BrowserSidePaneMetadata, BrowserUseSidePaneTab } from "@/lib/workspaceSidePane.js";

interface BrowserUseSidePaneContentProps {
  tab: BrowserUseSidePaneTab;
  isPanelVisible: boolean;
  isSelected: boolean;
  isCurrentTask: boolean;
  screenshotSurfaceRequest: BrowserViewScreenshotSurfacePreparePayload | null;
  initialUrl?: string;
  workspacePath: string;
  workspaceIdentity?: string;
  /** The current side-pane owner task, when the tab itself carries no session id. */
  ownerSessionId?: string;
  residencyGeneration?: number;
  /** Ends the tab's temporary signed-out session; Main discards its storage (specs/browser-use.md). */
  onEndTemporarySession?: (partition: string) => void;
  onUrlChange(url: string): void;
  onPageMetadataChange(metadata: BrowserSidePaneMetadata): void;
  /** Position inside a stacked side pane region (specs/side-pane-layout.md). */
  regionStyle?: CSSProperties;
}

/** browser-use-specific TabsContent: non-active tabs retain a real composited layout only during screenshot preparation. */
export function BrowserUseSidePaneContent({
  tab,
  isPanelVisible,
  isSelected,
  isCurrentTask,
  screenshotSurfaceRequest,
  initialUrl,
  workspacePath,
  workspaceIdentity,
  ownerSessionId,
  residencyGeneration,
  onEndTemporarySession,
  onUrlChange,
  onPageMetadataChange,
  regionStyle,
}: BrowserUseSidePaneContentProps): React.JSX.Element {
  // The image surface does not depend on the ResizablePanel's measured size: when the panel width is 0, Electron
  // guest will be Chromium. When there is no compositor surface, capturePage will fail. By the same token,
  // TabsContent is temporarily fixed to the compositing layer inside the window and uses near-transparent opacity to hide it visually; completely moving to the window
  // Viz will be considered offscreen and continue to return UnknownVizError. It is no longer involved in the right-side layout, nor is it a removed guest.
  const screenshotSurfaceStyle: CSSProperties | undefined = screenshotSurfaceRequest
    ? {
        position: "fixed",
        left: 0,
        top: 0,
        // When a fixed layer is above the window, the viewport misjudged by Fit can be displayed in full; Windows high DPI
        // Chromium clips the guest raster beyond the visible range; the native image lags behind and arrives later.
        // When the host window reaches its upper limit, Fit shrinks the real-visible painting, keeping the logical viewport aligned with the user preference.
        width: `${screenshotSurfaceRequest.viewport.width}px`,
        height: `${screenshotSurfaceRequest.viewport.height + 48}px`,
        maxWidth: screenshotSurfaceRequest.surfaceScaleMode === "unscaled" ? undefined : "100vw",
        maxHeight: screenshotSurfaceRequest.surfaceScaleMode === "unscaled" ? undefined : "100vh",
        pointerEvents: "none",
        // opacity=0 will give Chromium discard guest layer; 0.001 retain compositor surface, It is visually unseen.
        opacity: 0.001,
      }
    : undefined;

  return (
    <TabsContent
      value={tab.id}
      forceMount
      aria-hidden={!isSelected}
      inert={!isSelected ? true : undefined}
      data-browser-use-tab-id={tab.tabId}
      data-browser-screenshot-surface-state={screenshotSurfaceRequest ? "preparing" : undefined}
      className={cn(
        "h-full min-h-0 bg-background",
        isSelected
          ? "relative z-10 flex"
          : screenshotSurfaceRequest
            ? "pointer-events-none fixed z-0 flex overflow-hidden"
            : "hidden",
      )}
      style={screenshotSurfaceStyle ?? regionStyle}
    >
      <UnifiedBrowserView
        browserKey={tab.tabId}
        isAgentBrowser
        takeoverStrip={
          <TakeoverBrowserStrip
            workspaceKey={tab.workspaceKey ?? (workspaceIdentity?.trim() || workspacePath)}
            workspacePath={workspacePath}
            sessionId={tab.sessionId ?? (isCurrentTask ? ownerSessionId : undefined)}
          />
        }
        isResidencyRestore={tab.residency === "restoring"}
        isVisible={isPanelVisible && isSelected}
        isSelected={isSelected}
        isCurrentTask={isCurrentTask}
        screenshotSurfaceRequest={screenshotSurfaceRequest}
        initialUrl={initialUrl}
        faviconUrl={tab.faviconUrl}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        workspaceKey={tab.workspaceKey ?? (workspaceIdentity?.trim() || workspacePath)}
        remoteSessionId={tab.remoteSessionId ?? undefined}
        sessionId={tab.sessionId}
        partition={tab.partition}
        onEndTemporarySession={onEndTemporarySession}
        residencyGeneration={tab.residencyGeneration ?? residencyGeneration}
        browserUseOperationUntil={tab.browserUseOperationUntil}
        browserResizeBaselineVersion={tab.browserUseResizeBaselineVersion}
        onUrlChange={onUrlChange}
        onPageMetadataChange={onPageMetadataChange}
      />
    </TabsContent>
  );
}
