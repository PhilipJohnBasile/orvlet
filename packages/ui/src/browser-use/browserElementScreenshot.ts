// Main-side DPR-safe cropped guest element screenshot helper (specs/browser-local-servers.md, row 3319).
// Calling <webview>.capturePage() from the renderer can crash Chromium; instead, wait two
// animation frames after hiding the selection overlay and ask Main to capture & crop the frame.
import type { WebElementRect } from "@/lib/webElementContext.js";

import type { CaptureBrowserGuestPageRequest, CaptureBrowserGuestPageResult } from "@orvlet/shared";
export type {
  CaptureBrowserGuestPageClip, CaptureBrowserGuestPageRequest, CaptureBrowserGuestPageResult,
} from "@orvlet/shared";

/**
 * Waits two `requestAnimationFrame` ticks before reading guest viewport dimensions so any
 * selection highlight removed prior to capture has committed to the compositor frame.
 */
export const READ_VIEWPORT_AFTER_PAINT_SCRIPT = `new Promise((resolve) => {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    resolve({ width: window.innerWidth, height: window.innerHeight });
  }));
})`;

export interface BrowserElementScreenshotWebview {
  getWebContentsId(): number;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
}

function readViewport(value: unknown): { width: number; height: number } | null {
  if (typeof value !== "object" || value === null) return null;
  const { width, height } = value as { width?: unknown; height?: unknown };
  return typeof width === "number" &&
    typeof height === "number" &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
    ? { width, height }
    : null;
}

function isValidElementRect(rect: WebElementRect): boolean {
  return (
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

/**
 * Waits two guest animation frames after overlay removal, reads the CSS viewport dimensions,
 * and asks Main to capture and empirically crop the guest frame around `rect`.
 */
export async function captureBrowserElementScreenshot({
  captureGuestPage,
  rect,
  webview,
}: {
  captureGuestPage: (
    request: CaptureBrowserGuestPageRequest,
  ) => Promise<CaptureBrowserGuestPageResult>;
  rect: WebElementRect;
  webview: BrowserElementScreenshotWebview;
}): Promise<ArrayBuffer | null> {
  const webContentsId = webview.getWebContentsId();
  if (!Number.isSafeInteger(webContentsId) || webContentsId <= 0 || !isValidElementRect(rect)) {
    return null;
  }
  const viewport = readViewport(
    await webview.executeJavaScript(READ_VIEWPORT_AFTER_PAINT_SCRIPT),
  );
  if (!viewport) return null;
  const result = await captureGuestPage({
    webContentsId,
    format: "png",
    clip: {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
    },
  });
  if (!result.success || !result.data) {
    throw new Error(result.error ?? "capture_failed");
  }
  return result.data;
}
