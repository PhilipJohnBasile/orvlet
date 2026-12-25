import type { BrowserWindow, BrowserWindowConstructorOptions, Input } from "electron";
import type {
  BrowserPictureInPictureRequest,
  BrowserPictureInPictureToggleResult,
} from "@orvlet/shared";

export const BROWSER_PICTURE_IN_PICTURE_WIDTH = 440;
export const BROWSER_PICTURE_IN_PICTURE_HEIGHT = 284;
export const BROWSER_PICTURE_IN_PICTURE_MARGIN = 24;
export const BROWSER_PICTURE_IN_PICTURE_FRAME_INTERVAL_MS = 250;
export const BROWSER_PICTURE_IN_PICTURE_MAX_FRAME_BASE64_CHARS = 2_000_000;

export type { BrowserPictureInPictureRequest, BrowserPictureInPictureToggleResult };

/** Main-derived identity of one attached guest generation. Never accept this shape from renderer IPC. */
export interface BrowserPictureInPictureSource extends BrowserPictureInPictureRequest {
  windowId: number;
  browserId: string;
  browserGeneration: number;
  guestWebContentsId: number;
  guestGeneration: number;
}

export interface BrowserPictureInPictureBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserPictureInPictureControllerOptions {
  resolveSource(
    request: BrowserPictureInPictureRequest & { windowId: number },
  ): BrowserPictureInPictureSource | null;
  isSourceCurrent(source: BrowserPictureInPictureSource): boolean;
  acquireResidency(source: BrowserPictureInPictureSource, leaseId: string): boolean;
  releaseResidency(source: BrowserPictureInPictureSource, leaseId: string): void;
  /** Returns base64 JPEG pixels captured from the bound guest; never a URL, DOM, or browser command result. */
  captureFrame(source: BrowserPictureInPictureSource, signal: AbortSignal): Promise<string | null>;
  resolveOwnerWindow(windowId: number): BrowserWindow | null;
  createWindow(options: BrowserWindowConstructorOptions): BrowserWindow;
  workArea(
    ownerWindow: BrowserWindow,
  ): Pick<BrowserPictureInPictureBounds, "x" | "y" | "width" | "height">;
  focusTask(source: BrowserPictureInPictureSource): void;
  createLeaseId(): string;
  logger?: { warn(message: string): void };
}

interface ActivePictureInPicture {
  source: BrowserPictureInPictureSource;
  window: BrowserWindow;
  leaseId: string;
  timer?: ReturnType<typeof setTimeout>;
  frameInFlight: boolean;
  captureController: AbortController;
  closed: boolean;
}

function sameSource(
  left: BrowserPictureInPictureSource,
  right: BrowserPictureInPictureSource,
): boolean {
  return (
    left.tabId === right.tabId &&
    left.windowId === right.windowId &&
    left.workspaceKey === right.workspaceKey &&
    left.remoteSessionId === right.remoteSessionId &&
    left.sessionId === right.sessionId &&
    left.browserId === right.browserId &&
    left.browserGeneration === right.browserGeneration &&
    left.guestWebContentsId === right.guestWebContentsId &&
    left.guestGeneration === right.guestGeneration
  );
}

function boundsFor(workArea: BrowserPictureInPictureBounds): BrowserPictureInPictureBounds {
  const width = Math.min(BROWSER_PICTURE_IN_PICTURE_WIDTH, workArea.width);
  const height = Math.min(BROWSER_PICTURE_IN_PICTURE_HEIGHT, workArea.height);
  const rightMargin = Math.min(BROWSER_PICTURE_IN_PICTURE_MARGIN, workArea.width - width);
  const bottomMargin = Math.min(BROWSER_PICTURE_IN_PICTURE_MARGIN, workArea.height - height);
  return {
    x: Math.round(workArea.x + workArea.width - width - rightMargin),
    y: Math.round(workArea.y + workArea.height - height - bottomMargin),
    width,
    height,
  };
}

function previewHtml(): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
html,body{width:100%;height:100%;margin:0;background:#111;overflow:hidden}
body{display:grid;place-items:center}
img{display:block;width:100%;height:100%;object-fit:contain}
</style></head><body><img id="frame" alt="Live preview of the agent browser tab"></body></html>`)}`;
}

/** Return or Space, pressed once without Command, Control or Option (specs/browser-picture-in-picture.md, Lifecycle 6). */
function isActivationKey(
  input: Pick<Input, "type" | "key" | "isAutoRepeat" | "meta" | "control" | "alt">,
): boolean {
  return (
    input.type === "keyDown" &&
    (input.key === "Enter" || input.key === " ") &&
    !input.isAutoRepeat &&
    !input.meta &&
    !input.control &&
    !input.alt
  );
}

function frameUpdateScript(frameBase64: string): string | null {
  if (
    frameBase64.length === 0 ||
    frameBase64.length > BROWSER_PICTURE_IN_PICTURE_MAX_FRAME_BASE64_CHARS ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(frameBase64)
  ) {
    return null;
  }

  return `(function(){const frame=document.getElementById("frame");if(frame)frame.src="data:image/jpeg;base64,"+${JSON.stringify(frameBase64)};})()`;
}

/** Main-owned, single-window live preview. Browser/task truth stays in the existing guest and Local Host. */
export function createBrowserPictureInPictureController(
  options: BrowserPictureInPictureControllerOptions,
) {
  let active: ActivePictureInPicture | null = null;
  let disposed = false;

  function release(entry: ActivePictureInPicture): void {
    try {
      options.releaseResidency(entry.source, entry.leaseId);
    } catch {
      options.logger?.warn("[browser-pip] residency release failed");
    }
  }

  function closeEntry(entry: ActivePictureInPicture): void {
    if (entry.closed) return;
    entry.closed = true;
    if (active === entry) active = null;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.captureController.abort();
    release(entry);
    if (!entry.window.isDestroyed()) entry.window.destroy();
  }

  function close(): boolean {
    const entry = active;
    if (!entry) return false;
    closeEntry(entry);
    return true;
  }

  function isEntryCurrent(entry: ActivePictureInPicture): boolean {
    const ownerWindow = options.resolveOwnerWindow(entry.source.windowId);
    return (
      active === entry &&
      !disposed &&
      !entry.window.isDestroyed() &&
      options.isSourceCurrent(entry.source) &&
      Boolean(ownerWindow && !ownerWindow.isDestroyed())
    );
  }

  function scheduleFrame(entry: ActivePictureInPicture): void {
    if (!isEntryCurrent(entry) || entry.timer || entry.frameInFlight) return;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void captureFrame(entry);
    }, BROWSER_PICTURE_IN_PICTURE_FRAME_INTERVAL_MS);
    entry.timer.unref?.();
  }

  async function captureFrame(entry: ActivePictureInPicture): Promise<void> {
    if (!isEntryCurrent(entry)) {
      closeEntry(entry);
      return;
    }

    entry.frameInFlight = true;
    try {
      const frame = await options.captureFrame(entry.source, entry.captureController.signal);
      if (!isEntryCurrent(entry)) {
        closeEntry(entry);
        return;
      }
      if (!frame) return;
      const script = frameUpdateScript(frame);
      if (!script) {
        options.logger?.warn("[browser-pip] invalid preview frame ignored");
        return;
      }
      await entry.window.webContents.executeJavaScript(script);
    } catch {
      // A transient compositor/capture failure retries on the next bounded tick. A changed binding
      // is caught independently by isSourceCurrent and closes the view instead of retaining old pixels.
      options.logger?.warn("[browser-pip] preview frame capture failed");
    } finally {
      entry.frameInFlight = false;
      if (isEntryCurrent(entry)) scheduleFrame(entry);
      else closeEntry(entry);
    }
  }

  async function toggle(
    request: BrowserPictureInPictureRequest & { windowId: number },
  ): Promise<BrowserPictureInPictureToggleResult> {
    if (disposed) return "unavailable";
    const source = options.resolveSource(request);
    if (!source || source.windowId !== request.windowId || !options.isSourceCurrent(source)) {
      return "unavailable";
    }

    if (active && sameSource(active.source, source)) {
      close();
      return "closed";
    }
    close();

    const ownerWindow = options.resolveOwnerWindow(source.windowId);
    if (!ownerWindow || ownerWindow.isDestroyed()) return "unavailable";
    let workArea: Pick<BrowserPictureInPictureBounds, "x" | "y" | "width" | "height">;
    try {
      workArea = options.workArea(ownerWindow);
    } catch {
      options.logger?.warn("[browser-pip] display work area unavailable");
      return "unavailable";
    }
    if (workArea.width <= 0 || workArea.height <= 0) return "unavailable";
    const leaseId = options.createLeaseId();
    if (!options.acquireResidency(source, leaseId)) return "unavailable";

    let window: BrowserWindow;
    try {
      // Standalone, not a child of the owner: a child window is hidden while its parent is
      // minimized, which would hide the preview exactly when it is needed to return to the task.
      window = options.createWindow({
        ...boundsFor(workArea),
        show: false,
        frame: true,
        resizable: true,
        movable: true,
        focusable: true,
        // macOS: the first click on the inactive preview reaches the page, so one click returns.
        acceptFirstMouse: true,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        backgroundColor: "#111111",
        title: "Agent browser preview",
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webSecurity: true,
          allowRunningInsecureContent: false,
          spellcheck: false,
        },
      });
    } catch {
      options.releaseResidency(source, leaseId);
      options.logger?.warn("[browser-pip] floating window creation failed");
      return "unavailable";
    }

    const entry: ActivePictureInPicture = {
      source,
      window,
      leaseId,
      frameInFlight: false,
      captureController: new AbortController(),
      closed: false,
    };
    active = entry;
    try {
      // macOS ignores `maximizable: false` at creation for a resizable window.
      window.setMaximizable(false);
      window.setAlwaysOnTop(true, "floating");
      window.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
      window.setContentProtection(true);
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("context-menu", (event) => event.preventDefault());
      window.on("closed", () => closeEntry(entry));
      // A click returns to the task; focus alone must not, because macOS hands key focus to this
      // window when the owner is minimized or hidden, which would undo the user's minimize.
      window.webContents.on("input-event", (_event, input) => {
        if (input.type === "mouseDown" && isEntryCurrent(entry)) options.focusTask(entry.source);
      });
      // Keyboard path (Lifecycle 6): Return or Space on the focused preview does what a click does.
      window.webContents.on("before-input-event", (_event, input) => {
        if (isActivationKey(input) && isEntryCurrent(entry)) options.focusTask(entry.source);
      });
      await window.loadURL(previewHtml());
      if (!isEntryCurrent(entry)) {
        closeEntry(entry);
        return "unavailable";
      }
      window.webContents.on("will-navigate", (event) => event.preventDefault());
      entry.frameInFlight = true;
      try {
        const frame = await options.captureFrame(source, entry.captureController.signal);
        if (!frame || !isEntryCurrent(entry)) {
          closeEntry(entry);
          options.logger?.warn("[browser-pip] first preview frame unavailable");
          return "unavailable";
        }
        const script = frameUpdateScript(frame);
        if (!script) {
          closeEntry(entry);
          options.logger?.warn("[browser-pip] invalid first preview frame ignored");
          return "unavailable";
        }
        await window.webContents.executeJavaScript(script);
      } finally {
        entry.frameInFlight = false;
      }
      if (!isEntryCurrent(entry)) {
        closeEntry(entry);
        return "unavailable";
      }
      window.showInactive();
      scheduleFrame(entry);
      return "opened";
    } catch {
      if (active === entry) closeEntry(entry);
      options.logger?.warn("[browser-pip] floating preview failed to start");
      return "unavailable";
    }
  }

  function closeForOwnerWindow(windowId: number): void {
    if (active?.source.windowId === windowId) close();
  }

  function closeForTab(tabId: string, windowId?: number): void {
    if (
      active?.source.tabId === tabId &&
      (windowId === undefined || active.source.windowId === windowId)
    ) {
      close();
    }
  }

  return {
    toggle,
    close,
    closeForOwnerWindow,
    closeForTab,
    dispose(): void {
      disposed = true;
      close();
    },
    /** True for the open floating view's own window, which is never a main window (Lifecycle 8). */
    isPreviewWindow(window: { readonly id: number } | null | undefined): boolean {
      return Boolean(
        window && active && !active.window.isDestroyed() && active.window.id === window.id,
      );
    },
    isOpenFor(tabId: string, windowId?: number): boolean {
      return Boolean(
        active &&
        active.source.tabId === tabId &&
        (windowId === undefined || active.source.windowId === windowId) &&
        isEntryCurrent(active),
      );
    },
  };
}
