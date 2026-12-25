/**
 * Main process error handling (specs/standalone-desktop.md, "Main process errors").
 *
 * Records `uncaughtException` and `unhandledRejection` locally (scrubbed), and for an uncaught
 * exception shows one plain prompt with Restart Orvlet (normal quit path) and Keep Running. Never
 * exits by itself, never stacks or loops prompts, stays silent during quit, and never throws.
 * Pure and injectable so it is unit-testable without Electron; Main owns only the process here,
 * never task or session state.
 */

export interface MainProcessErrorLogger {
  info: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export interface MainProcessErrorPromptOptions {
  readonly type: "error";
  readonly title: string;
  readonly message: string;
  readonly detail: string;
  readonly buttons: readonly [string, string];
  readonly defaultId: 0;
  readonly cancelId: 1;
  readonly noLink: true;
}

export type MainProcessErrorAction = "restart" | "keep-running";

export interface MainProcessErrorPromptPlan {
  readonly options: MainProcessErrorPromptOptions;
  readonly actions: readonly [MainProcessErrorAction, MainProcessErrorAction];
}

export interface MainProcessErrorRuntime {
  logger: MainProcessErrorLogger;
  /** Writes the queued log lines synchronously, so the record survives if the process dies. */
  flushLogsSync: () => void;
  isReady: () => boolean;
  isQuitting: () => boolean;
  /** Application-modal native prompt. */
  showMessageBox: (options: MainProcessErrorPromptOptions) => Promise<{ response: number }>;
  /** Plain error box that works before the app is ready. */
  showErrorBox: (title: string, content: string) => void;
  /**
   * Restarts through the normal quit path (quit-while-tasks confirmation, Host cleanup, relaunch).
   * Resolves false when the user cancelled, so Orvlet keeps running.
   */
  restart: () => Promise<boolean>;
  /** Folder of the local Main log, shown to the user. */
  logDirectory: () => string;
  /** Replaced by `~` in recorded messages and stacks. */
  homeDirectory?: string;
  now?: () => number;
}

/** A parentless macOS dialog blocks Main and cannot be dismissed with an AbortSignal. */
export async function confirmStalledRestart<Window extends {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isFocused(): boolean;
  isMinimized?(): boolean;
  showInactive?(): void;
}>(
  windows: readonly Window[],
  signal: AbortSignal,
  show: (parent: Window, options: {
    type: "warning"; title: string; message: string; detail: string; buttons: string[];
    defaultId: number; cancelId: number; noLink: boolean; signal: AbortSignal;
  }) => Promise<{ response: number }>,
): Promise<boolean> {
  if (signal.aborted) return false;
  const available = windows.filter((win) => !win.isDestroyed());
  const canPresent = (win: Window) => win.isVisible() && !win.isMinimized?.();
  const visible = available.filter(canPresent);
  const parent = visible.find((win) => win.isFocused()) ?? visible[0] ?? available[0];
  if (!parent) return false;
  if (!canPresent(parent)) parent.showInactive?.();
  if (signal.aborted || parent.isDestroyed() || !canPresent(parent)) return false;
  const { response } = await show(parent, {
    type: "warning",
    title: "Orvlet",
    message: "Orvlet is still preparing to restart",
    detail: "Restarting now may lose unsaved changes or interrupt running tasks.",
    buttons: ["Wait", "Restart Now"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    signal,
  });
  return !signal.aborted && response === 1;
}

/** Runs only after the normal quit confirmation. A timeout cannot authorize data loss. */
export async function restartAfterMainError(
  runtime: {
    prepareQuit: () => Promise<void>;
    confirmForce: (signal: AbortSignal) => Promise<boolean>;
    relaunch: (force: boolean) => void;
  },
  warningDelayMs = 15_000,
): Promise<void> {
  const prepared = runtime.prepareQuit().then(() => "ready" as const);
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const delayed = new Promise<"delayed">((resolve) => {
      timer = setTimeout(() => resolve("delayed"), warningDelayMs);
    });
    const state = await Promise.race([prepared, delayed]).finally(() => clearTimeout(timer));
    if (state === "ready") break;

    const prompt = new AbortController();
    try {
      const choice = await Promise.race([prepared, runtime.confirmForce(prompt.signal)]);
      if (choice === "ready") break;
      if (choice) {
        runtime.relaunch(true);
        return;
      }
    } finally {
      prompt.abort();
    }
  }
  runtime.relaunch(false);
}

/** After Keep Running, errors in this window are only recorded (no prompt loop). */
export const MAIN_ERROR_PROMPT_COOLDOWN_MS = 60_000;
const MAX_MESSAGE_LENGTH = 1_000;
const MAX_STACK_LINES = 12;

function scrubText(text: string, homeDirectory: string | undefined, maxLength: number): string {
  let value = text;
  if (homeDirectory && homeDirectory.length > 1) value = value.split(homeDirectory).join("~");
  return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
}

/**
 * What is recorded about an error: name, code, message (truncated) and the first stack lines, with
 * the home directory written as `~`. A non-Error value is recorded by type, or as a short string.
 * The logger's credential redaction runs on top of this.
 */
export function describeMainProcessError(
  value: unknown,
  homeDirectory?: string,
): Record<string, string> {
  if (value instanceof Error) {
    const described: Record<string, string> = {
      name: value.name,
      message: scrubText(value.message, homeDirectory, MAX_MESSAGE_LENGTH),
    };
    const code = (value as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") described.code = String(code);
    if (typeof value.stack === "string") {
      const stack = value.stack.split("\n").slice(1, MAX_STACK_LINES + 1).map((line) => line.trim());
      described.stack = scrubText(stack.join(" | "), homeDirectory, MAX_MESSAGE_LENGTH * 4);
    }
    return described;
  }
  if (typeof value === "string") {
    return { type: "string", message: scrubText(value, homeDirectory, MAX_MESSAGE_LENGTH) };
  }
  return { type: value === null ? "null" : typeof value };
}

export function buildMainProcessErrorPromptPlan(logDirectory: string): MainProcessErrorPromptPlan {
  return {
    options: {
      type: "error",
      title: "Orvlet",
      message: "Orvlet ran into a problem",
      detail:
        "Something went wrong in Orvlet's main process, and Orvlet may not work correctly until it restarts. " +
        "Restart Orvlet closes and reopens it the normal way.\n\n" +
        `Details were written to the local log in ${logDirectory}. Nothing was sent anywhere.`,
      buttons: ["Restart Orvlet", "Keep Running"],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    },
    actions: ["restart", "keep-running"],
  };
}

const STARTUP_ERROR_TITLE = "Orvlet ran into a problem while starting";

export interface MainProcessErrorHandler {
  handleUncaughtException(error: unknown, origin?: string): void;
  handleUnhandledRejection(reason: unknown): void;
  getState(): { promptOpen: boolean; restartInProgress: boolean; promptsShown: number };
}

export function createMainProcessErrorHandler(runtime: MainProcessErrorRuntime): MainProcessErrorHandler {
  const now = runtime.now ?? (() => Date.now());
  let promptOpen = false;
  let restartInProgress = false;
  let startupBoxShown = false;
  let cooldownUntil = 0;
  let promptsShown = 0;

  const safely = (action: () => void): void => {
    try {
      action();
    } catch {
      // The error handler must never throw; a throw here would end the process.
    }
  };

  // Main installs this handler before the quit state it reads is initialized; an error that early must
  // still reach the startup error box instead of failing inside the check.
  const isQuitting = (): boolean => {
    try {
      return runtime.isQuitting();
    } catch {
      return false;
    }
  };
  const isReady = (): boolean => {
    try {
      return runtime.isReady();
    } catch {
      return false;
    }
  };

  const record = (kind: string, value: unknown, origin?: string): void => {
    safely(() =>
      runtime.logger.error(`[main-error] ${kind}`, {
        ...(origin ? { origin } : {}),
        ...describeMainProcessError(value, runtime.homeDirectory),
      }),
    );
  };

  const showPrompt = async (): Promise<void> => {
    promptOpen = true;
    promptsShown += 1;
    try {
      const plan = buildMainProcessErrorPromptPlan(runtime.logDirectory());
      const result = await runtime.showMessageBox(plan.options);
      const action = plan.actions[result.response] ?? "keep-running";
      if (action === "restart" && !isQuitting()) {
        restartInProgress = true;
        safely(() => runtime.logger.info("[main-error] restarting Orvlet after an error"));
        let restarting = false;
        try {
          restarting = await runtime.restart();
        } catch (error) {
          record("restart after an error failed", error);
        }
        if (!restarting) {
          restartInProgress = false;
          cooldownUntil = now() + MAIN_ERROR_PROMPT_COOLDOWN_MS;
          safely(() => runtime.logger.info("[main-error] restart did not start; Orvlet keeps running"));
        }
        return;
      }
      cooldownUntil = now() + MAIN_ERROR_PROMPT_COOLDOWN_MS;
      safely(() => runtime.logger.info("[main-error] the user chose to keep running"));
    } catch (error) {
      cooldownUntil = now() + MAIN_ERROR_PROMPT_COOLDOWN_MS;
      record("error prompt failed", error);
    } finally {
      promptOpen = false;
    }
  };

  const handleUncaughtException = (error: unknown, origin?: string): void => {
    safely(() => {
      record("uncaughtException", error, origin);
      safely(runtime.flushLogsSync);
      if (restartInProgress || promptOpen) return;
      if (isQuitting()) {
        runtime.logger.info("[main-error] error during quit; the quit continues");
        return;
      }
      if (!isReady()) {
        if (startupBoxShown) return;
        startupBoxShown = true;
        runtime.showErrorBox(
          STARTUP_ERROR_TITLE,
          `Something went wrong while Orvlet was starting, and it may not work correctly. Quit and open Orvlet again if it does not respond.\n\nDetails were written to the local log in ${runtime.logDirectory()}. Nothing was sent anywhere.`,
        );
        return;
      }
      if (now() < cooldownUntil) return;
      void showPrompt();
    });
  };

  const handleUnhandledRejection = (reason: unknown): void => {
    // Recorded only: a rejected fire-and-forget promise leaves no half-run synchronous state.
    record("unhandledRejection", reason);
  };

  return {
    handleUncaughtException,
    handleUnhandledRejection,
    getState: () => ({ promptOpen, restartInProgress, promptsShown }),
  };
}

/** Installs the handler on the Main process (once). */
export function installMainProcessErrorHandlers(
  processLike: {
    on(event: "uncaughtException", listener: (error: Error, origin: string) => void): unknown;
    on(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
  },
  handler: MainProcessErrorHandler,
): void {
  processLike.on("uncaughtException", (error, origin) => handler.handleUncaughtException(error, origin));
  processLike.on("unhandledRejection", (reason) => handler.handleUnhandledRejection(reason));
}
