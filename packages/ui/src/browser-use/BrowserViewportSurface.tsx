import { useCallback, useEffect, useState, type RefObject } from "react";
import {
  BROWSER_VIEW_RESTORE_BOOTSTRAP_URL,
  TID_BROWSER_WEBVIEW,
  type BrowserViewportSize,
} from "@orvlet/shared";
import { TriangleAlertIcon } from "lucide-react";
import { ResponsiveBrowserViewport } from "@/browser-use/ResponsiveBrowserViewport.js";
import {
  resolveResponsiveBrowserGuestLayout,
  type BrowserViewportZoom,
} from "@/browser-use/browserViewportZoom.js";
import { cn } from "@/components/lib/utils.js";
import {
  BrowserEmptyState,
  BrowserGuestFailureState,
  BrowserLoadErrorState,
} from "@/EmbeddedBrowserPaneParts.js";
import {
  DEFAULT_BROWSER_URL,
  isCertificateBrowserLoadErrorCode,
  type BrowserState,
} from "@/embeddedBrowserHelpers.js";

import { EMBEDDED_BROWSER_SHARED_PARTITION } from "@/lib/browserPreviewUrl.js";

export function BrowserViewportSurface({
  browserRegionRef,
  browserState,
  desktopZoomFactor,
  isResidencyRestore,
  formatMessage,
  isEmptyBrowserState,
  isComposed,
  isResponsiveMode,
  isViewportEmulated = isResponsiveMode,
  onRetryGuest,
  onRetryLoad,
  onViewportResize,
  onViewportSizeChange,
  onWebviewRef,
  partition = EMBEDDED_BROWSER_SHARED_PARTITION,
  shouldMountWebview = true,
  showResizeWarning,
  webviewGeneration,
  viewportSize,
  viewportZoom,
}: {
  browserRegionRef: RefObject<HTMLDivElement | null>;
  browserState: BrowserState;
  desktopZoomFactor: number;
  isResidencyRestore: boolean;
  formatMessage: (descriptor: { id: string }, values?: Record<string, number | string>) => string;
  isEmptyBrowserState: boolean;
  isComposed: boolean;
  isResponsiveMode: boolean;
  isViewportEmulated?: boolean;
  onRetryGuest: () => void;
  onRetryLoad: () => void;
  onViewportResize: () => void;
  onViewportSizeChange: (viewportSize: BrowserViewportSize) => void;
  onWebviewRef: (node: ElectronWebviewTag | null) => void;
  /** Browser profile Main chose for the tab; fixed for the life of the webview (specs/browser-use.md). */
  partition?: string;
  shouldMountWebview?: boolean;
  showResizeWarning: boolean;
  webviewGeneration: number;
  viewportSize: BrowserViewportSize;
  viewportZoom: BrowserViewportZoom;
}): React.JSX.Element {
  const { guestFailure } = browserState;
  // guest Process failure priority load error: The first was not even a picture, the latter was only this navigation was rejected.
  const loadError = !guestFailure && browserState.errorMessage ? browserState.errorMessage : null;
  // of nature viewport no metrics Fixed logical size, temporary responsive frame Not represented guest can be expanded.
  const responsiveGuestLayout = resolveResponsiveBrowserGuestLayout(desktopZoomFactor);
  const responsiveGuestLayoutScale = isViewportEmulated ? responsiveGuestLayout.layoutScale : 1;
  const responsiveGuestTransformScale = isViewportEmulated
    ? responsiveGuestLayout.transformScale
    : 1;
  const needsResponsiveGuestLayout = isResponsiveMode && responsiveGuestLayoutScale !== 1;
  const responsiveGuestLayoutSize = `calc(100% * ${responsiveGuestLayoutScale})`;
  const handleWebviewRef = useCallback(
    (node: ElectronWebviewTag | null) => {
      onWebviewRef(node);
    },
    [onWebviewRef],
  );
  // A mounted `<webview>` keeps the source it was created with. When a residency restore finishes,
  // flipping the restore bootstrap source back to about:blank would navigate the restored guest
  // to a blank page (for example a supervised tab recovered after a restart, specs/browser-use.md,
  // "Attention supervision (row 1531)").
  const liveWebviewSrc = isResidencyRestore ? BROWSER_VIEW_RESTORE_BOOTSTRAP_URL : DEFAULT_BROWSER_URL;
  const [mountedWebviewSrc, setMountedWebviewSrc] = useState<{ generation: number; src: string } | null>(null);
  useEffect(() => {
    if (!shouldMountWebview) {
      setMountedWebviewSrc(null);
      return;
    }
    setMountedWebviewSrc((current) =>
      current?.generation === webviewGeneration ? current : { generation: webviewGeneration, src: liveWebviewSrc },
    );
  }, [liveWebviewSrc, shouldMountWebview, webviewGeneration]);
  const webviewSrc =
    mountedWebviewSrc?.generation === webviewGeneration ? mountedWebviewSrc.src : liveWebviewSrc;

  return (
    <div
      ref={browserRegionRef}
      className="relative min-h-0 min-w-0 flex-1 overflow-hidden bg-background"
    >
      {showResizeWarning ? (
        <div
          role="status"
          aria-live="polite"
          data-browser-resize-warning="visible"
          className="pointer-events-none absolute top-2 right-2 left-2 z-20 mx-auto flex w-fit max-w-full items-center gap-2 rounded-xl border border-popover-border bg-popover px-3 py-2 text-ui-base font-medium text-foreground shadow-md"
        >
          <span
            aria-hidden="true"
            data-browser-resize-warning-accent="visible"
            className="h-5 w-0.5 shrink-0 rounded-full bg-warning"
          />
          <TriangleAlertIcon aria-hidden="true" className="size-4 shrink-0 text-warning" />
          <span>{formatMessage({ id: "browser.resizeDuringOperationWarning" })}</span>
        </div>
      ) : null}
      <ResponsiveBrowserViewport
        active={isResponsiveMode}
        desktopZoomFactor={desktopZoomFactor}
        isComposed={isComposed}
        onResize={onViewportResize}
        onViewportSizeChange={onViewportSizeChange}
        viewportSize={viewportSize}
        zoom={viewportZoom}
      >
        {guestFailure ? (
          <BrowserGuestFailureState
            formatMessage={formatMessage}
            guestFailure={guestFailure}
            onRetry={onRetryGuest}
          />
        ) : loadError ? (
          <BrowserLoadErrorState
            errorMessage={loadError}
            formatMessage={formatMessage}
            isCertificateError={isCertificateBrowserLoadErrorCode(browserState.loadErrorCode)}
            onRetry={onRetryLoad}
          />
        ) : isEmptyBrowserState ? (
          <BrowserEmptyState
            key="empty-state"
            browserState={browserState}
            formatMessage={formatMessage}
            isGuestStarting={shouldMountWebview && !browserState.isReady}
          />
        ) : null}
        {/* Free size switch only changes stability frame of CSS Width, no conditions to replace webview The Father’s Level;
            otherwise Electron guest It will be rebuilt and lost the web page history. the empty page remains directly hidden webview,Ensure the empty position is visible.
            Electron 41 Also requested nodeintegrationinsubframes by guest Create a statement for real navigation children frame Fixed load preload.
            allowpopups If waiting ref Return again setAttribute,guest Completed attach,target=_blank will be
            Chromium The authority boundaries are silent; it must be React Exit the string before entering the nodes attribute;Types of statements are only used
            surrounded @types/react the Electron boolean attribute The modeling boolean Caused by React DOM to the police.
            generation only when guest renderer It has been unusual when it comes to expansion; normal shift/resize The original node must continue to be reused.
            New construction human tab and about:blank guest When it is charged, Electron The independent synthesis
            It is possible to paint a white first-hand style hidden before the host. therefore only after navigation confirmation is created human guest;
            has been created guest Keep stable charging. */}
        {shouldMountWebview ? (
          <webview
            key={`webview:${webviewGeneration}`}
            ref={handleWebviewRef}
            allowpopups={"" as unknown as boolean}
            src={webviewSrc}
            partition={partition}
            nodeintegrationinsubframes="true"
            // Keep JavaScript dialogs for the browser-tab controller. A `<webview>` guest otherwise
            // auto-dismisses them before `Page.javascriptDialogOpening` can be answered.
            webpreferences="disableDialogs=false"
            data-browser-compositor-scale={isResponsiveMode ? desktopZoomFactor : undefined}
            data-browser-layout-scale={isResponsiveMode ? responsiveGuestLayoutScale : undefined}
            data-browser-transform-scale={
              isResponsiveMode ? responsiveGuestTransformScale : undefined
            }
            data-testid={TID_BROWSER_WEBVIEW}
            data-browser-resize-dimmed={showResizeWarning ? "true" : undefined}
            className={cn(
              "browser-use-viewport h-full min-h-0 w-full",
              isEmptyBrowserState || guestFailure || loadError ? "hidden" : "inline-flex",
            )}
            // Electron of `<webview>` Independence guest surface Yes page zoom The synthesis is not parallel: when increasing
            // by main of CDP metrics scale correction raster; Close the hour first 1 / zoom The expansion system is reduced again.
            // absolute Avoid compensation for pollution Fit of scroll extent.
            // This only changes the host’s layout/of synthesis; guest zoom, CSS viewport, DPR and Browser Use Reading remains unchanged.
            style={{
              // Web page tabs are defaultly used white in browser terms; here only set up webview The bottom of the nodes,
              // Not to increase coverage, nor to guest The page injects or covers any style.
              backgroundColor: "#fff",
              // Electron guest surface Maybe earlier Tailwind hidden The first class completed the first synthesis,
              // Caused a new tab White shade; the creation of the time visibility The window can be closed.
              ...(isEmptyBrowserState ? { visibility: "hidden" as const } : {}),
              ...(isResponsiveMode
                ? {
                    ...(needsResponsiveGuestLayout
                      ? {
                          height: responsiveGuestLayoutSize,
                          left: 0,
                          position: "absolute" as const,
                          top: 0,
                          width: responsiveGuestLayoutSize,
                        }
                      : {}),
                    ...(responsiveGuestTransformScale !== 1
                      ? {
                          transform: `scale(${responsiveGuestTransformScale})`,
                          transformOrigin: "top left",
                        }
                      : {}),
                  }
                : {}),
            }}
          />
        ) : null}
      </ResponsiveBrowserViewport>
    </div>
  );
}
