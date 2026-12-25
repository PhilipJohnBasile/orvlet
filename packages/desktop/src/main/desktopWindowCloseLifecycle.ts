// Close handling of a main window (specs/desktop-windows.md §2, keep running after the window
// closes; §5 asks first while agent tasks run). On `close`, the last visible main window is hidden
// instead (`event.preventDefault()`), so Electron never emits `closed` for it and its Local Host
// keeps running; only a real close reaches `closed`, which disposes the Host. Electron-free so the
// wiring is tested with a fake window.
import { handleDarwinWindowCloseRequest } from "./desktopDarwinCloseBehavior.js";

export interface CloseLifecycleWindow {
  isFullScreen(): boolean;
  setFullScreen(flag: boolean): void;
  hide(): void;
  on(event: "close", listener: (event: { preventDefault(): void }) => void): unknown;
  on(event: "closed", listener: () => void): unknown;
}

export function attachMainWindowCloseLifecycle(options: {
  win: CloseLifecycleWindow;
  label: string;
  forceQuit: () => boolean;
  /** Another main window (with its own Host) is visible. */
  hasOtherVisibleMainWindow: () => boolean;
  /** False cancels this close: the user chose Cancel in the running-task question (§5). */
  confirmClose?: (hasOtherVisibleMainWindow: boolean) => boolean;
  /** The window really closed: dispose its Host and remote sessions. */
  onClosed: () => void;
  logger: { info: (...args: unknown[]) => void };
}): void {
  options.win.on("close", (event) => {
    const hasOtherVisibleMainWindow = options.hasOtherVisibleMainWindow();
    if (options.confirmClose && !options.confirmClose(hasOtherVisibleMainWindow)) {
      event.preventDefault();
      options.logger.info(`[createWindow] close cancelled by the running-task confirmation (${options.label})`);
      return;
    }
    if (
      handleDarwinWindowCloseRequest({
        win: options.win,
        forceQuit: options.forceQuit(),
        hasOtherVisibleMainWindow,
        label: options.label,
        logger: options.logger,
      })
    ) {
      event.preventDefault();
    }
  });
  options.win.on("closed", options.onClosed);
}
