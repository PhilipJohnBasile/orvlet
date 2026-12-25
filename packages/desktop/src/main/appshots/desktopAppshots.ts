// Appshots (specs/appshots.md): an optional global shortcut that captures the frontmost window of
// another app and hands it to a main window's composer. Main owns the shortcut, the permission
// status check and the capture (through the Computer Use helper's screenshot-only instance); the
// renderer only attaches the image it receives.
import {
  defaultAppshotShortcut,
  type AppshotDelivery,
  type QuickEntryStatus,
} from "@orvlet/shared";
import type { AppshotCaptureResult } from "../computerUse/computerUseController.js";
import {
  createQuickEntryShortcutRegistration,
  type GlobalShortcutLike,
  type QuickEntrySettings,
} from "../desktopQuickEntry.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export interface AppshotTargetWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  webContents: { isDestroyed(): boolean; send(channel: string, payload: unknown): void };
}

export interface DesktopAppshotsDeps {
  platform: NodeJS.Platform;
  globalShortcut: GlobalShortcutLike;
  /**
   * Screen Recording status without prompting (`systemPreferences.getMediaAccessStatus("screen")`):
   * "granted", "denied", "restricted", "not-determined" or "unknown".
   */
  screenAccessStatus(): string;
  /**
   * The capture itself; the Computer Use controller's `captureFrontmostWindow`. The flag is on only
   * while Settings → Appshots → Include app text is on (specs/appshots.md, row 3151).
   */
  captureFrontmostWindow(options?: { includeAppText?: boolean }): Promise<AppshotCaptureResult>;
  /** The main window the result goes to (focused, else most recently focused). */
  targetWindow(): AppshotTargetWindow | null;
  channel: string;
  logger: Logger;
  now?(): number;
}

export type DesktopAppshotsSettings = QuickEntrySettings & {
  /** Settings → Appshots → Include app text (specs/appshots.md, row 3151). Default off. */
  includeAppText?: boolean;
};

export function createDesktopAppshots(deps: DesktopAppshotsDeps) {
  const now = deps.now ?? Date.now;
  let capturing: Promise<void> | null = null;
  let includeAppText = false;

  const deliver = (delivery: AppshotDelivery): boolean => {
    const window = deps.targetWindow();
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) {
      deps.logger.warn("[appshots] no main window to deliver to");
      return false;
    }
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    window.webContents.send(deps.channel, delivery);
    return true;
  };

  const captureOnce = async (): Promise<void> => {
    // Status only: never `askForMediaAccess`, never desktopCapturer (both can show the prompt).
    if (deps.screenAccessStatus() !== "granted") {
      deps.logger.info("[appshots] Screen Recording is not granted; nothing captured");
      deliver({ ok: false, code: "screen_recording_permission_missing" });
      return;
    }
    let result: AppshotCaptureResult;
    try {
      result = await deps.captureFrontmostWindow(includeAppText ? { includeAppText: true } : undefined);
    } catch (error) {
      deps.logger.warn(`[appshots] capture threw: ${error instanceof Error ? error.message : String(error)}`);
      result = { ok: false, code: "screenshot_failed" };
    }
    if (!result.ok) {
      deps.logger.info(`[appshots] nothing captured (${result.code})`);
      deliver({ ok: false, code: result.code, ...(result.app ? { app: result.app } : {}) });
      return;
    }
    // Only the fact is logged: never the image or the window title.
    deps.logger.info("[appshots] captured the front window");
    deliver({
      ok: true,
      app: result.app,
      ...(result.windowTitle ? { windowTitle: result.windowTitle } : {}),
      mimeType: result.mimeType,
      data: result.data,
      width: result.width,
      height: result.height,
      capturedAt: now(),
      ...(result.appText ? { appText: result.appText } : {}),
    });
  };

  /** One capture per keypress; presses while a capture runs are ignored. */
  const trigger = (): Promise<void> => {
    if (deps.platform !== "darwin") return Promise.resolve();
    if (capturing) return capturing;
    capturing = captureOnce().finally(() => {
      capturing = null;
    });
    return capturing;
  };

  const registration = createQuickEntryShortcutRegistration({
    globalShortcut: deps.globalShortcut,
    onTrigger: () => void trigger(),
    logger: deps.logger,
    defaultShortcut: defaultAppshotShortcut,
    scope: "appshots",
  });

  return {
    trigger,
    applySettings(settings: DesktopAppshotsSettings): void {
      includeAppText = settings.includeAppText === true;
      // macOS only: elsewhere the shortcut is never registered.
      registration.apply(deps.platform === "darwin" ? settings : { enabled: false });
    },
    setSuspended(suspended: boolean): void {
      registration.setSuspended(suspended);
    },
    status(): QuickEntryStatus {
      return { ...registration.status(), supported: deps.platform === "darwin" };
    },
    dispose(): void {
      registration.dispose();
    },
  };
}

export type DesktopAppshots = ReturnType<typeof createDesktopAppshots>;
