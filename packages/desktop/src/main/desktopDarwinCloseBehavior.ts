interface DarwinCloseAwareWindow {
  isFullScreen(): boolean;
  setFullScreen(flag: boolean): void;
  hide(): void;
}

export function handleDarwinWindowCloseRequest(options: {
  win: DarwinCloseAwareWindow;
  forceQuit: boolean;
  /**
   * Another main window is still visible. Only the last main window hides on close (a Dock click
   * shows it again); any other one really closes, so its Local Host is disposed instead of staying
   * alive behind a window nothing can reveal (specs/desktop-windows.md, New Window).
   */
  hasOtherVisibleMainWindow?: boolean;
  label: string;
  logger: { info: (...args: unknown[]) => void };
  /** Defaults to `process.platform`. Hiding instead of closing is macOS behavior only. */
  platform?: NodeJS.Platform;
}): boolean {
  if ((options.platform ?? process.platform) !== "darwin") {
    return false;
  }
  if (options.forceQuit || options.hasOtherVisibleMainWindow) {
    return false;
  }

  if (options.win.isFullScreen()) {
    // macOS native full screen occupies its own Space; before that, there was still a "red dot" = hiding the window.
    // Calling hide() while directly in full screen will hide the window into the full-screen Space; the user sees a black screen, but the window is not really closed.
    // Here, first exit full screen so that "stop" returns to a normal window in the full-screen scenario, avoiding leaving a black Space.
    options.win.setFullScreen(false);
    options.logger.info(
      `[createWindow] fullscreen close converted to leave-full-screen (${options.label})`,
    );
    return true;
  }

  options.win.hide();
  options.logger.info(`[createWindow] window hidden instead of closed (${options.label})`);
  return true;
}
