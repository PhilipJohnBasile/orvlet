/** In Chromium's Viz surface implementation, CopyFromSurface throws UnknownVizError before the surface is established; once the surface
 * is established, the same request succeeds immediately. Other failures (guest destruction, window teardown, etc.) are all fatal. */
export function isTransientScreenshotCaptureError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("UnknownVizError");
}

interface ScreenshotTransientRetryContext {
  target: "owner" | "guest";
  windowId: number;
  webContentsId: number;
}

const TRANSIENT_CAPTURE_RETRY_DELAY_MS = 100;
// Budget must be smaller than the 3s surface prepare time (BROWSER_SCREENSHOT_SURFACE_PREPARE_TIMEOUT_MS),
// Leave headroom for the renderer.
const TRANSIENT_CAPTURE_RETRY_BUDGET_MS = 2_000;

/**
 * Transient retry budget for prepare-phase detection: UnknownVizError is transient, so the caller retries immediately instead of re-checking;
 * consecutive failures beyond the budget mean giving up (return a fast failure); a success resets the count.
 */
export class DesktopBrowserScreenshotTransientRetry {
  private startedAt: number | undefined;
  private attempts = 0;

  constructor(
    private readonly options: {
      delayMs?: number;
      budgetMs?: number;
      log?(message: string): void;
    } = {},
  ) {}

  retryDelayMs(): number {
    return this.options.delayMs ?? TRANSIENT_CAPTURE_RETRY_DELAY_MS;
  }

  /** Records a transient failure; returns false once the budget is exhausted and no more attempts are allowed. */
  schedule(context: ScreenshotTransientRetryContext): boolean {
    this.startedAt ??= Date.now();
    this.attempts += 1;
    if (
      Date.now() - this.startedAt >=
      (this.options.budgetMs ?? TRANSIENT_CAPTURE_RETRY_BUDGET_MS)
    ) {
      this.options.log?.(
        `[browser-screenshot-activity] transient capture retry budget exhausted target=${context.target} windowId=${context.windowId} webContentsId=${context.webContentsId} attempts=${this.attempts}`,
      );
      return false;
    }
    this.options.log?.(
      `[browser-screenshot-activity] transient capture retry scheduled target=${context.target} windowId=${context.windowId} webContentsId=${context.webContentsId} attempt=${this.attempts} delayMs=${this.retryDelayMs()}`,
    );
    return true;
  }

  reset(): void {
    this.startedAt = undefined;
    this.attempts = 0;
  }
}
