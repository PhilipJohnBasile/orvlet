/**
 * Renderer crash recovery dialog, hung-window prompt and emergency restart controller (row 3318).
 *
 * Pure/injectable Main-process policy so filtering, multi-window Reload vs. Restart choices,
 * single-dialog deduplication, stale-response suppression, and non-blocking `app.relaunch()` +
 * `app.exit(0)` behavior are directly unit-testable without spawning Electron.
 */

export interface CrashRecoveryLogger {
  info: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export interface CrashRecoveryWindowLike {
  readonly id?: number;
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  readonly webContents: {
    isCrashed(): boolean;
    reload(): void;
    /** Ends a hung renderer so a reload can replace it (Electron's documented hung-page recovery). */
    forcefullyCrashRenderer?(): void;
    on?(
      event: "render-process-gone",
      listener: (event: unknown, details: { reason: string; exitCode: number }) => void,
    ): void;
  };
}

export interface CrashRecoveryDialogOptions {
  readonly type: "error";
  readonly title: string;
  readonly message: string;
  readonly detail: string;
  readonly buttons: readonly [string, string, string];
  readonly defaultId: 0;
  readonly cancelId: 2;
  readonly noLink: true;
}

export type CrashRecoveryDialogAction = "reload" | "restart" | "dismiss";

export interface CrashRecoveryDialogPlan {
  readonly options: CrashRecoveryDialogOptions;
  readonly actions: readonly [
    CrashRecoveryDialogAction,
    CrashRecoveryDialogAction,
    CrashRecoveryDialogAction,
  ];
}

/**
 * Builds the native English crash-recovery dialog plan. When another healthy main window is still
 * open, Reload Window is promoted to the default action (`defaultId: 0`) so the user can recover
 * the crashed window without disrupting sibling windows; otherwise Restart Orvlet is the default.
 */
export function buildCrashRecoveryDialogPlan(input: {
  hasHealthySiblingMainWindow: boolean;
}): CrashRecoveryDialogPlan {
  if (input.hasHealthySiblingMainWindow) {
    return {
      options: {
        type: "error",
        title: "Orvlet",
        message: "This Orvlet window stopped unexpectedly",
        detail:
          "Other Orvlet windows are still running. Reload this window to recover without disrupting them, or restart Orvlet to relaunch all windows.",
        buttons: ["Reload Window", "Restart Orvlet", "Dismiss"],
        defaultId: 0,
        cancelId: 2,
        noLink: true,
      },
      actions: ["reload", "restart", "dismiss"],
    };
  }
  return {
    options: {
      type: "error",
      title: "Orvlet",
      message: "This Orvlet window stopped unexpectedly",
      detail:
        "You can restart Orvlet to recover, or reload this window. Unsaved changes may be lost.",
      buttons: ["Restart Orvlet", "Reload Window", "Dismiss"],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    },
    actions: ["restart", "reload", "dismiss"],
  };
}

export interface UnresponsiveWindowDialogOptions {
  readonly type: "warning";
  readonly title: string;
  readonly message: string;
  readonly detail: string;
  readonly buttons: readonly [string, string, string];
  readonly defaultId: 0;
  readonly cancelId: 0;
  readonly noLink: true;
}

export type UnresponsiveWindowDialogAction = "wait" | "reload" | "restart";

export interface UnresponsiveWindowDialogPlan {
  readonly options: UnresponsiveWindowDialogOptions;
  readonly actions: readonly [
    UnresponsiveWindowDialogAction,
    UnresponsiveWindowDialogAction,
    UnresponsiveWindowDialogAction,
  ];
}

/** How long a main window may stay unresponsive before the prompt appears. */
export const UNRESPONSIVE_WINDOW_GRACE_MS = 3_000;

/** After Wait, how long before a still-hung window is asked again (no prompt loop). */
export const UNRESPONSIVE_WINDOW_REASK_MS = 15_000;

/**
 * How long after Reload Window ends a hung renderer its exit still counts as intended. The forced
 * kill reports its gone event at once; after this window, or once that event has been seen, the
 * window's next renderer exit is treated as a real crash again.
 */
export const RELOAD_KILL_EXPECTATION_MS = 10_000;

/**
 * Builds the native English prompt for a main window that stopped responding. Wait is the default
 * and the cancel choice, so closing the prompt never discards anything; the prompt closes by itself
 * when the window responds again.
 */
export function buildUnresponsiveWindowDialogPlan(): UnresponsiveWindowDialogPlan {
  return {
    options: {
      type: "warning",
      title: "Orvlet",
      message: "This Orvlet window is not responding",
      detail:
        "You can keep waiting for it, reload this window, or restart Orvlet. Reloading or restarting may lose unsaved changes in this window. Restarting also stops tasks that are running in other Orvlet windows.",
      buttons: ["Wait", "Reload Window", "Restart Orvlet"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    },
    actions: ["wait", "reload", "restart"],
  };
}

export const CRASH_RECOVERY_DIALOG_OPTIONS: CrashRecoveryDialogOptions =
  buildCrashRecoveryDialogPlan({ hasHealthySiblingMainWindow: false }).options;

export const MULTI_WINDOW_CRASH_RECOVERY_DIALOG_OPTIONS: CrashRecoveryDialogOptions =
  buildCrashRecoveryDialogPlan({ hasHealthySiblingMainWindow: true }).options;

export interface RendererCrashRecoveryRuntime {
  relaunch(): void;
  exit(exitCode: number): void;
  showMessageBox(
    window: CrashRecoveryWindowLike,
    options: CrashRecoveryDialogOptions | UnresponsiveWindowDialogOptions,
    signal?: AbortSignal,
  ): Promise<{ response: number }>;
  hasHealthySiblingMainWindow?: (crashedWindow: CrashRecoveryWindowLike) => boolean;
  flushLogs?: () => void;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  unresponsiveGraceMs?: number;
  unresponsiveReaskMs?: number;
}

/**
 * Decides whether a `render-process-gone` event warrants showing the crash recovery prompt.
 * Ignores clean exits, `killed` with exitCode 0, auxiliary windows, destroyed windows, and
 * shutdown-in-progress. Non-zero `killed` exits (such as `forcefullyCrashRenderer` reporting
 * `killed` + exitCode 2 on macOS) remain eligible for recovery.
 */
export function shouldOfferRendererCrashRecovery(
  details: { reason: string; exitCode: number },
  context: {
    isMainWindow: boolean;
    isDestroyed: boolean;
    isQuitting: boolean;
  },
): boolean {
  if (!context.isMainWindow || context.isDestroyed || context.isQuitting) {
    return false;
  }
  if (details.reason === "clean-exit") {
    return false;
  }
  if (details.reason === "killed" && details.exitCode === 0) {
    return false;
  }
  return true;
}

export interface RendererCrashRecoveryController {
  restartAppAfterCrash(logger: CrashRecoveryLogger): void;
  showRendererCrashDialog(options: {
    window: CrashRecoveryWindowLike;
    isQuitting: () => boolean;
    hasHealthySiblingMainWindow?: () => boolean;
    logger: CrashRecoveryLogger;
  }): Promise<void>;
  handleRenderProcessGone(options: {
    window: CrashRecoveryWindowLike;
    details: { reason: string; exitCode: number };
    isMainWindow: boolean;
    isQuitting: () => boolean;
    hasHealthySiblingMainWindow?: () => boolean;
    logger: CrashRecoveryLogger;
  }): Promise<void>;
  /** A main window stopped responding: prompt after the grace period unless it responds first. */
  handleUnresponsive(options: {
    window: CrashRecoveryWindowLike;
    isMainWindow: boolean;
    isQuitting: () => boolean;
    logger: CrashRecoveryLogger;
  }): void;
  /** The window responds again: cancel a pending prompt and close an open one. */
  handleResponsive(window: CrashRecoveryWindowLike, logger?: CrashRecoveryLogger): void;
  getState(): {
    dialogOpen: boolean;
    restartRequested: boolean;
    unresponsiveDialogOpen: boolean;
    pendingUnresponsiveWindows: number;
  };
}

export function createRendererCrashRecoveryController(
  runtime: RendererCrashRecoveryRuntime,
): RendererCrashRecoveryController {
  let crashRecoveryDialogOpen = false;
  let crashRestartRequested = false;
  let unresponsiveDialogOpen = false;
  const setTimer = runtime.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer =
    runtime.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const unresponsiveGraceMs = runtime.unresponsiveGraceMs ?? UNRESPONSIVE_WINDOW_GRACE_MS;
  const unresponsiveReaskMs = runtime.unresponsiveReaskMs ?? UNRESPONSIVE_WINDOW_REASK_MS;
  /** Hung main windows: the grace timer, then the open prompt's abort handle. */
  const unresponsive = new Map<
    CrashRecoveryWindowLike,
    { timer: unknown; abort: AbortController | null; isQuitting: () => boolean; logger: CrashRecoveryLogger }
  >();
  /**
   * Windows whose renderer this controller ended for a reload, with the timer that drops the mark.
   * Only a `killed` exit inside that time is taken as the intended one, so a stale mark (a gone event
   * Electron never sent) cannot hide a later real crash.
   */
  const reloadKilledWindows = new Map<CrashRecoveryWindowLike, unknown>();
  const clearReloadKill = (win: CrashRecoveryWindowLike): void => {
    if (reloadKilledWindows.has(win)) clearTimer(reloadKilledWindows.get(win));
    reloadKilledWindows.delete(win);
  };
  const expectReloadKill = (win: CrashRecoveryWindowLike): void => {
    clearReloadKill(win);
    reloadKilledWindows.set(
      win,
      setTimer(() => {
        reloadKilledWindows.delete(win);
      }, RELOAD_KILL_EXPECTATION_MS),
    );
  };

  const forgetUnresponsive = (win: CrashRecoveryWindowLike): void => {
    const entry = unresponsive.get(win);
    if (!entry) return;
    unresponsive.delete(win);
    if (entry.timer !== null) clearTimer(entry.timer);
    entry.abort?.abort();
  };

  const deferOpenUnresponsivePrompts = (): void => {
    for (const [win, entry] of unresponsive) {
      if (!entry.abort) continue;
      entry.abort.abort();
      entry.abort = null;
      entry.timer = setTimer(() => void showUnresponsivePrompt(win), unresponsiveGraceMs);
    }
  };

  const restartAppAfterCrash = (logger: CrashRecoveryLogger): void => {
    if (crashRestartRequested) return;
    crashRestartRequested = true;
    try {
      logger.info("[crash-recovery] restarting application");
      // After a renderer crash, renderer or Host quit barriers may deadlock; emergency restart
      // flushes logs and relaunches directly without waiting on normal quit confirmation.
      try {
        runtime.flushLogs?.();
      } catch {
        // Best-effort log flush must never block emergency recovery.
      }
      runtime.relaunch();
      runtime.exit(0);
    } catch (error) {
      crashRestartRequested = false;
      throw error;
    }
  };

  const showRendererCrashDialog = async (options: {
    window: CrashRecoveryWindowLike;
    isQuitting: () => boolean;
    hasHealthySiblingMainWindow?: () => boolean;
    logger: CrashRecoveryLogger;
  }): Promise<void> => {
    const { window: win, isQuitting, hasHealthySiblingMainWindow, logger } = options;
    // A crash replaces any hung-window prompt for the same window.
    forgetUnresponsive(win);
    if (crashRecoveryDialogOpen || crashRestartRequested || win.isDestroyed() || isQuitting()) {
      return;
    }
    crashRecoveryDialogOpen = true;
    // One prompt at a time, and the crash takes precedence: another window's open hung-window
    // prompt closes without acting and is asked again after a grace period.
    deferOpenUnresponsivePrompts();
    try {
      if (win.isMinimized()) win.restore();
      win.show();
      const siblingOpen =
        hasHealthySiblingMainWindow?.() ?? runtime.hasHealthySiblingMainWindow?.(win) ?? false;
      const plan = buildCrashRecoveryDialogPlan({ hasHealthySiblingMainWindow: siblingOpen });
      const result = await runtime.showMessageBox(win, plan.options);
      // While the dialog awaited user input, the window may have closed or recovered, or the app
      // may have started quitting; never act on a stale response.
      if (win.isDestroyed() || !win.webContents.isCrashed() || isQuitting()) {
        return;
      }
      const action = plan.actions[result.response];
      if (action === "restart") {
        restartAppAfterCrash(logger);
      } else if (action === "reload") {
        logger.info("[crash-recovery] reloading crashed window", {
          ...(win.id !== undefined ? { windowId: win.id } : {}),
        });
        win.webContents.reload();
      }
    } catch (error) {
      logger.error("[crash-recovery] recovery dialog failed:", error);
    } finally {
      crashRecoveryDialogOpen = false;
    }
  };

  const handleRenderProcessGone = async (options: {
    window: CrashRecoveryWindowLike;
    details: { reason: string; exitCode: number };
    isMainWindow: boolean;
    isQuitting: () => boolean;
    hasHealthySiblingMainWindow?: () => boolean;
    logger: CrashRecoveryLogger;
  }): Promise<void> => {
    const expectedKill = reloadKilledWindows.has(options.window);
    clearReloadKill(options.window);
    if (expectedKill && options.details.reason === "killed") {
      // The hung-window prompt's Reload ended this renderer on purpose; it is not a crash.
      forgetUnresponsive(options.window);
      return;
    }
    forgetUnresponsive(options.window);
    if (
      !shouldOfferRendererCrashRecovery(options.details, {
        isMainWindow: options.isMainWindow,
        isDestroyed: options.window.isDestroyed(),
        isQuitting: options.isQuitting(),
      })
    ) {
      return;
    }
    await showRendererCrashDialog({
      window: options.window,
      isQuitting: options.isQuitting,
      hasHealthySiblingMainWindow: options.hasHealthySiblingMainWindow,
      logger: options.logger,
    });
  };

  const showUnresponsivePrompt = async (win: CrashRecoveryWindowLike): Promise<void> => {
    const entry = unresponsive.get(win);
    if (!entry) return;
    entry.timer = null;
    const { isQuitting, logger } = entry;
    if (crashRestartRequested || win.isDestroyed() || win.webContents.isCrashed() || isQuitting()) {
      return void unresponsive.delete(win);
    }
    if (crashRecoveryDialogOpen || unresponsiveDialogOpen) {
      // One prompt at a time. Chromium does not repeat `unresponsive` while the window stays hung,
      // so wait for the other prompt instead of forgetting this window.
      entry.timer = setTimer(() => void showUnresponsivePrompt(win), unresponsiveGraceMs);
      return;
    }
    const abort = new AbortController();
    entry.abort = abort;
    unresponsiveDialogOpen = true;
    try {
      const plan = buildUnresponsiveWindowDialogPlan();
      const result = await runtime.showMessageBox(win, plan.options, abort.signal);
      if (abort.signal.aborted || unresponsive.get(win) !== entry) return;
      entry.abort = null;
      if (win.isDestroyed() || win.webContents.isCrashed() || isQuitting()) {
        unresponsive.delete(win);
        return;
      }
      const action = plan.actions[result.response] ?? "wait";
      if (action === "wait") {
        // Ask again later if it is still not responding; never re-prompt right away.
        entry.timer = setTimer(() => void showUnresponsivePrompt(win), unresponsiveReaskMs);
        return;
      }
      unresponsive.delete(win);
      if (action === "restart") {
        restartAppAfterCrash(logger);
        return;
      }
      logger.info("[crash-recovery] reloading unresponsive window", {
        ...(win.id !== undefined ? { windowId: win.id } : {}),
      });
      if (win.webContents.forcefullyCrashRenderer) {
        expectReloadKill(win);
        win.webContents.forcefullyCrashRenderer();
      }
      win.webContents.reload();
    } catch (error) {
      // An aborted prompt was closed on purpose (responsive, closed, crashed or deferred for a crash
      // prompt); whoever aborted it already decided what happens to the window's entry.
      if (!abort.signal.aborted) {
        logger.error("[crash-recovery] unresponsive-window prompt failed:", error);
        if (unresponsive.get(win) === entry) unresponsive.delete(win);
      }
    } finally {
      unresponsiveDialogOpen = false;
    }
  };

  const handleUnresponsive = (options: {
    window: CrashRecoveryWindowLike;
    isMainWindow: boolean;
    isQuitting: () => boolean;
    logger: CrashRecoveryLogger;
  }): void => {
    const { window: win, isQuitting, logger } = options;
    if (!options.isMainWindow || win.isDestroyed() || isQuitting() || crashRestartRequested) return;
    // The crash event monitor (desktopCrashCapture.ts) already logs every unresponsive window.
    if (unresponsive.has(win)) return;
    const entry = {
      timer: null as unknown,
      abort: null as AbortController | null,
      isQuitting,
      logger,
    };
    unresponsive.set(win, entry);
    entry.timer = setTimer(() => void showUnresponsivePrompt(win), unresponsiveGraceMs);
  };

  const handleResponsive = (win: CrashRecoveryWindowLike, logger?: CrashRecoveryLogger): void => {
    if (!unresponsive.has(win)) return;
    logger?.info("[crash-recovery] main window is responding again", {
      ...(win.id !== undefined ? { windowId: win.id } : {}),
    });
    forgetUnresponsive(win);
  };

  return {
    restartAppAfterCrash,
    showRendererCrashDialog,
    handleRenderProcessGone,
    handleUnresponsive,
    handleResponsive,
    getState: () => ({
      dialogOpen: crashRecoveryDialogOpen,
      restartRequested: crashRestartRequested,
      unresponsiveDialogOpen,
      pendingUnresponsiveWindows: unresponsive.size,
    }),
  };
}
