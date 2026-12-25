import { useEffect, useRef, useState } from "react";
import type {
  BrowserViewScreenshotSurfacePreparePayload,
  BrowserViewScreenshotSurfaceReleasePayload,
} from "@orvlet/shared";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { BrowserSidePaneTab, BrowserUseSidePaneTab, WorkspaceSidePaneTab } from "@/lib/workspaceSidePane.js";
import { logger } from "@/logger.js";

/** Validate native IPC data before using it to compose an existing guest. */
export function isBrowserScreenshotSurfacePreparePayload(
  value: unknown,
): value is BrowserViewScreenshotSurfacePreparePayload {
  if (!value || typeof value !== "object") return false;
  const payload = value as BrowserViewScreenshotSurfacePreparePayload;
  const nonempty = (text: unknown) => typeof text === "string" && text.trim().length > 0;
  return [payload.requestId, payload.workspaceKey, payload.sessionId, payload.browserId,
    payload.tabId].every(nonempty) &&
    Number.isInteger(payload.browserGeneration) && payload.browserGeneration >= 0 &&
    Number.isInteger(payload.webContentsId) && payload.webContentsId > 0 &&
    !!payload.viewport && Number.isFinite(payload.viewport.width) && payload.viewport.width > 0 &&
    Number.isFinite(payload.viewport.height) && payload.viewport.height > 0 &&
    (payload.surfaceOwnerSessionId === undefined || nonempty(payload.surfaceOwnerSessionId)) &&
    (payload.remoteSessionId === undefined || nonempty(payload.remoteSessionId));
}

function matchesTab(
  tab: BrowserUseSidePaneTab,
  payload: BrowserViewScreenshotSurfacePreparePayload,
): boolean {
  return (
    tab.workspaceKey === payload.workspaceKey &&
    tab.sessionId === payload.sessionId &&
    tab.browserId === payload.browserId &&
    tab.browserGeneration === payload.browserGeneration &&
    tab.tabId === payload.tabId &&
    (tab.remoteSessionId ?? "") === (payload.remoteSessionId ?? "")
  );
}

/**
 * A tab recovered across processes (browser: the browserId /
 * browserGeneration in the renderer registry permanently holds the old process's value; after the tab takes over a new round of scope, the main side's
 * owner is updated, but the renderer has no reliable synchronization channel (the residency transition only changes
 * state to bring in a new value). If prepare/release strictly matched this, the restored tab's screenshot
 * surface would always fail to match: prepare is silently ignored → screenshots stay stale for 3s; release never fires on death
 * → the pane dies as an almost transparent fixed layer (the user perceives a transparent cover / false death)
 * workspaceKey + sessionId + tabId are matched — tabId is the only full uuid; the first two prevent
 * workspace/session collisions; staleness is handled by the main-side coordinator in the request generation.
 */
function matchesTabLoose(
  tab: BrowserUseSidePaneTab,
  payload: BrowserViewScreenshotSurfacePreparePayload,
): boolean {
  return (
    tab.workspaceKey === payload.workspaceKey &&
    tab.sessionId === payload.sessionId &&
    tab.tabId === payload.tabId &&
    (tab.remoteSessionId ?? "") === (payload.remoteSessionId ?? "")
  );
}

function matchesRequest(
  request: BrowserViewScreenshotSurfacePreparePayload,
  payload: BrowserViewScreenshotSurfaceReleasePayload,
): boolean {
  return (
    request.requestId === payload.requestId &&
    request.workspaceKey === payload.workspaceKey &&
    request.sessionId === payload.sessionId &&
    request.tabId === payload.tabId &&
    request.webContentsId === payload.webContentsId &&
    request.browserId === payload.browserId &&
    request.browserGeneration === payload.browserGeneration &&
    request.surfaceOwnerSessionId === payload.surfaceOwnerSessionId &&
    (request.remoteSessionId ?? "") === (payload.remoteSessionId ?? "")
  );
}

function findScreenshotSurfaceTab(
  tabs: readonly WorkspaceSidePaneTab[],
  payload: BrowserViewScreenshotSurfacePreparePayload,
): BrowserUseSidePaneTab | undefined {
  return tabs.find(
    (tab): tab is BrowserUseSidePaneTab => tab.type === "browser-use" && matchesTab(tab, payload),
  );
}

/**
 * After prepare has been received by the renderer, browserGeneration may keep updating with attach/restore.
 * The same request must be sent to the original tab; the main side handles staleness and protection in the request generation.
 */
export function findScreenshotSurfaceTabForRender(
  tabs: readonly WorkspaceSidePaneTab[],
  payload: BrowserViewScreenshotSurfacePreparePayload,
): BrowserUseSidePaneTab | BrowserSidePaneTab | undefined {
  if (!isBrowserScreenshotSurfacePreparePayload(payload)) return undefined;
  if (payload.surfaceOwnerSessionId !== undefined) {
    return tabs.find((tab): tab is BrowserSidePaneTab =>
      tab.type === "browser" && tab.id === payload.tabId &&
      tab.workspaceKey === payload.workspaceKey &&
      tab.ownerTaskId === payload.surfaceOwnerSessionId &&
      (tab.remoteSessionId ?? "") === (payload.remoteSessionId ?? "") &&
      tab.residency !== "suspended" && tab.residency !== "suspend-pending");
  }
  return (
    findScreenshotSurfaceTab(tabs, payload) ??
    tabs.find(
      (tab): tab is BrowserUseSidePaneTab =>
        tab.type === "browser-use" && matchesTabLoose(tab, payload),
    )
  );
}

/**
 * prepare acceptance matching: strict scope takes priority over fate; for a tab recovered across processes, the registry scope data
 * stays at the old process's value (see the matchesTabLoose note), so matching must be relaxed before prepare is accepted.
 */
function findScreenshotSurfaceTabForPrepare(
  tabs: readonly WorkspaceSidePaneTab[],
  payload: BrowserViewScreenshotSurfacePreparePayload,
): BrowserUseSidePaneTab | BrowserSidePaneTab | undefined {
  return findScreenshotSurfaceTabForRender(tabs, payload);
}

/**
 * Only the request matched to the current renderer tab registry is retained.Request is not allowed to be stored in the workspace,
 * nor to synthesize desktop state for remote/replayable tasks.
 */
export function useBrowserScreenshotSurfaceRequest(
  tabs: readonly WorkspaceSidePaneTab[],
): BrowserViewScreenshotSurfacePreparePayload | null {
  const platform = usePlatform();
  const [request, setRequest] = useState<BrowserViewScreenshotSurfacePreparePayload | null>(null);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;

  useEffect(() => {
    const disposePrepare = platform.onBrowserViewScreenshotSurfacePrepare?.((payload) => {
      // browser-use operations will update the tab registry; the previous effect depends on tabs,
      // command and React effect cleanup will briefly remove the IPC listener, so prepare messages are
      // permanently lost and the back-screen stays full for 30 seconds. listener is only registered following the platform lifecycle, reading the latest tabs at match time.
      if (!findScreenshotSurfaceTabForPrepare(tabsRef.current, payload)) {
        logger.debug("[browser-use] Ignoring the present renderer tab The screenshot surface prepare", {
          requestId: payload.requestId,
          tabId: payload.tabId,
        });
        return;
      }
      logger.debug("[browser-use] receiving screenshots surface prepare", {
        requestId: payload.requestId,
        tabId: payload.tabId,
        webContentsId: payload.webContentsId,
      });
      setRequest((current) => {
        if (current && current.requestId !== payload.requestId) {
          logger.debug("[browser-use] Keep the picture still ready surface request", {
            requestId: current.requestId,
            tabId: current.tabId,
          });
          return current;
        }
        return payload;
      });
    });
    const disposeRelease = platform.onBrowserViewScreenshotSurfaceRelease?.((payload) => {
      setRequest((current) => {
        if (!current || !matchesRequest(current, payload)) {
          return current;
        }
        return null;
      });
    });
    return () => {
      disposePrepare?.();
      disposeRelease?.();
    };
  }, [platform]);

  return request;
}
