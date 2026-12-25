/**
 * The smallest abstraction of the controlled view: the executor only depends on these methods, making it easy to use a stub instead of the real (not really) Electron webContents.
 * The real implementation is provided by browserGuestManager using the `<webview>` guest's webContents + webContents.debugger.
 */
export interface ControlledViewWebContents {
  loadURL(url: string): Promise<void>;
  getURL(): string;
  getTitle(): string;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  reload(): void;
  /**
   * Execute the script in the page context and return the value of the last expression (structured cloning).
   * browserGuestManager wires it to `guest.executeJavaScript(script, true)` (userGesture=true, matching the element-picker convention).
   */
  executeJavaScript(script: string): Promise<unknown>;
}

export interface ControlledViewCdp {
  /** Direct communication with webContents.debugger.sendCommand; sessionId is used for cross-process iframe/OOPIF targets. */
  send(method: string, params?: unknown, sessionId?: string): Promise<unknown>;
}

export interface ControlledView {
  webContents: ControlledViewWebContents;
  cdp: ControlledViewCdp;
  /**
   * Screenshot of a viewport already composited by the host compositor. Only for ordinary images without clip and not fullPage;
   * Desktop production reads the guest surface directly from the main process instead of through CDP.
   */
  captureViewportScreenshot?: () => Promise<string | undefined>;
  /**
   * A free-size guest's visible surface preserves the host backing scale; screenshots are still calculated in CSS px.
   * The executor only reads CDP layout metrics when the tab is opened and actually tests the raster.
   */
  normalizeScreenshotToCssPixels?: boolean;
  /**
   * The host image engine provides high-quality sampling capability; the executor does not depend directly on Electron,
   * desktop production uses nativeImage, and testing or other hosts can inject an equivalent.
   */
  resizeScreenshotToCssPixels?: (
    base64Png: string,
    target: { height: number; width: number },
  ) => Promise<string | undefined> | string | undefined;
}

export interface BrowserPoint {
  cx: number;
  cy: number;
}
