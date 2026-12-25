import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { app, BrowserWindow, dialog } from "electron";
import type { WebContents } from "electron";
import { type Locale, PlatformChannels, isOrvletShareLinkUrl } from "@orvlet/shared";
import { isShortcutUrl } from "@orvlet/shared/shortcuts-spotlight";
import { extractTaskLinkId, extractWorkspaceOpenPath, isWorkspaceOpenUrl } from "./desktopDeepLinkUrl.js";
import {
  DEV_PROTOCOL_HANDLER_OPT_IN_ENV,
  decideProtocolClientRegistration,
} from "./desktopProtocolClientRegistration.js";
import { runtimeBackgroundAcceptance } from "./desktopRuntimeEnv.js";
import { activateMainWindow } from "./primaryWindowCoordinator.js";
import { DeepLinkRendererReadiness } from "./deepLinkRendererReadiness.js";

interface DeepLinkWorkspaceGateOptions {
  confirmationCopy?: ExternalWorkspaceOpenDialogCopy;
  /**
   * Receives `orvlet://recipe` and `orvlet://extension/install` links (specs/orvlet-links.md); they
   * are queued for a confirmation sheet and never act on their own.
   */
  onShareLink?: (url: string) => void;
  /** Resolves the main application window used to present the confirmation dialog. */
  resolveApplicationWindow?: () => BrowserWindow | null;
}

export interface ExternalWorkspaceOpenDialogCopy {
  buttons: [string, string];
  title: string;
  message: string;
  detail: (path: string) => string;
}

const rendererReadiness = new DeepLinkRendererReadiness();

/** Shortcuts actions (specs/shortcuts-and-spotlight.md); links that arrive before it is set wait. */
let shortcutUrlHandler: ((url: string) => boolean) | null = null;
const pendingShortcutUrls: string[] = [];
const MAX_PENDING_SHORTCUT_URLS = 5;

export function setShortcutUrlHandler(handler: (url: string) => boolean): void {
  shortcutUrlHandler = handler;
  for (const url of pendingShortcutUrls.splice(0)) handler(url);
}

function focusDeepLinkTargetWindow(targetWindow: BrowserWindow): void {
  // On macOS, open-url only returns when the URL is submitted to the current instance; the window is not automatically brought back to the front.
  // Previously this was done only before the IPC transfer; the user is left in the external application after the directory is opened from the system service.
  // Here the routing clearly activates and focuses the target window on success, unifying the back-navigation experience across platforms.
  activateMainWindow(targetWindow, runtimeBackgroundAcceptance, () => app.show());
}

export function isValidLocalWorkspaceDirectory(path: string): boolean {
  if (!path || path.includes("\0") || isNetworkWorkspacePath(path) || !isAbsolute(path)) {
    return false;
  }

  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function isNetworkWorkspacePath(path: string): boolean {
  // Only a leading // or \\ is normalized to \\ at the start;
  // A single / (a Unix absolute path) will not be mistaken for a UNC network path.
  const normalized = path.replace(/\//gu, "\\");
  return normalized.startsWith("\\\\") || /^\\\\\?\\UNC\\/iu.test(normalized);
}

export function resolveExternalWorkspaceOpenDialogCopy(
  _locale: Locale,
): ExternalWorkspaceOpenDialogCopy {
  return {
    buttons: ["Open folder", "Cancel"],
    title: "Open external Orvlet link?",
    message: "Open this folder in Orvlet?",
    detail: (path) =>
      `${path}\n\nOnly open folders from sources you trust. Project settings may affect the agent runtime.`,
  };
}

export function confirmExternalWorkspaceOpen(
  path: string,
  logger: { warn: (...args: unknown[]) => void },
  parentWindow: BrowserWindow | null,
  copy: ExternalWorkspaceOpenDialogCopy = resolveExternalWorkspaceOpenDialogCopy("en-US"),
): boolean {
  const options = {
    type: "warning" as const,
    buttons: copy.buttons,
    defaultId: 1,
    cancelId: 1,
    title: copy.title,
    message: copy.message,
    detail: copy.detail(path),
    noLink: true,
  };
  const response = parentWindow
    ? dialog.showMessageBoxSync(parentWindow, options)
    : dialog.showMessageBoxSync(options);
  const confirmed = response === 0;
  if (!confirmed) {
    logger.warn("[deep-link] User cancels opening external links workspace", { path });
  }
  return confirmed;
}

export function handleOpenWorkspacePath(
  path: string,
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void },
  options: {
    allowWithoutReadyWindow?: boolean;
    resolveApplicationWindow?: () => BrowserWindow | null;
  } = {},
): boolean {
  if (!isValidLocalWorkspaceDirectory(path)) {
    logger.warn("[deep-link] Open workspace path invalid, ignored", { path });
    return false;
  }

  const targetWindow = options.resolveApplicationWindow
    ? options.resolveApplicationWindow()
    : (BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null);
  if (targetWindow) {
    const targetWebContentsId = targetWindow.webContents.id;
    if (rendererReadiness.route(path, targetWebContentsId) === "queued") {
      focusDeepLinkTargetWindow(targetWindow);
      // At cold start, or while a window is still restoring its tabs, the renderer has not subscribed to
      // open-workspace requests yet; an IPC sent now would be lost. Deliver it on RendererReady.
      logger.info("[deep-link] Workspace open request queued until the window's renderer is ready", {
        windowId: targetWebContentsId,
        path,
      });
      return true;
    }

    targetWindow.webContents.send(PlatformChannels.OpenWorkspacePath, path);
    focusDeepLinkTargetWindow(targetWindow);
    logger.info("[deep-link] Workspace open request route successfully", {
      windowId: targetWebContentsId,
      path,
    });
    return true;
  }

  if (!options.allowWithoutReadyWindow) {
    logger.warn("[deep-link] Workspace open request has no window to deliver to", { path });
    return false;
  }

  rendererReadiness.queueWithoutWindow(path);
  logger.info("[deep-link] Workspace open request queued until a window's renderer is ready", { path });
  return false;
}

export function handleDeepLink(
  url: string,
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void },
  options: DeepLinkWorkspaceGateOptions = {},
): boolean {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    logger.warn("[deep-link] Unable to analyze URL:", url);
    return false;
  }

  if (options.onShareLink && isOrvletShareLinkUrl(url)) {
    options.onShareLink(url);
    return true;
  }

  // `orvlet://task/<id>[?workspace=…]` opens a task on this Mac through the shortcut router.
  const taskLinkId = extractTaskLinkId(parsedUrl);
  if (taskLinkId !== undefined) {
    const shortcut = new URL("orvlet://shortcuts/open-task");
    shortcut.searchParams.set("id", taskLinkId);
    const scope = parsedUrl.searchParams.get("workspace");
    if (scope) shortcut.searchParams.set("workspace", scope);
    return handleDeepLink(shortcut.toString(), logger, options);
  }

  if (isShortcutUrl(parsedUrl)) {
    if (shortcutUrlHandler) return shortcutUrlHandler(url);
    if (pendingShortcutUrls.length < MAX_PENDING_SHORTCUT_URLS) pendingShortcutUrls.push(url);
    return true;
  }

  if (!isWorkspaceOpenUrl(parsedUrl)) {
    return false;
  }

  const workspacePath = extractWorkspaceOpenPath(parsedUrl);
  if (!workspacePath) {
    logger.warn("[deep-link] Workspace open request is missing path, has been ignored", {
      host: parsedUrl.hostname,
      path: parsedUrl.pathname,
    });
    return false;
  }

  if (isNetworkWorkspacePath(workspacePath)) {
    // A network path (`//host/share`) could trigger SMB authentication during statSync.
    // deep link It is an external input, which must be rejected by the network path before any file system detects.
    logger.warn("[deep-link] Network workspace path denied", { path: workspacePath });
    return false;
  }

  const targetWindow = options.resolveApplicationWindow
    ? options.resolveApplicationWindow()
    : (BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null);
  // orvlet://workspace/open From the browser/IM External applications are not equal to the users
  // Orvlet Internal selection directory; confirmation must occur in statSync Before, avoid the project configuration being silently trusted.
  if (!confirmExternalWorkspaceOpen(workspacePath, logger, targetWindow, options.confirmationCopy)) {
    return true;
  }

  return handleOpenWorkspacePath(workspacePath, logger, {
    allowWithoutReadyWindow: true,
    resolveApplicationWindow: options.resolveApplicationWindow,
  });
}

export function registerDeepLinkProtocol(
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
  },
) {
  const schemes = ["orvlet"];
  // A development run (`electron .`) must name its entry script, or the OS would launch bare Electron.
  const defaultAppArgs =
    process.defaultApp && process.argv.length >= 2
      ? { execPath: process.execPath, args: [resolve(process.argv[1]!)] }
      : undefined;

  for (const scheme of schemes) {
    const decision = decideProtocolClientRegistration({
      isPackaged: app.isPackaged,
      env: process.env,
      isAlreadyDefault: () =>
        defaultAppArgs
          ? app.isDefaultProtocolClient(scheme, defaultAppArgs.execPath, defaultAppArgs.args)
          : app.isDefaultProtocolClient(scheme),
    });
    if (!decision.register) {
      logger.info("[deep-link] Protocol handler registration skipped", {
        scheme,
        reason: decision.reason,
        ...(decision.reason === "development"
          ? { optIn: `${DEV_PROTOCOL_HANDLER_OPT_IN_ENV}=1` }
          : {}),
      });
      continue;
    }
    const ok = defaultAppArgs
      ? app.setAsDefaultProtocolClient(scheme, defaultAppArgs.execPath, defaultAppArgs.args)
      : app.setAsDefaultProtocolClient(scheme);
    if (!ok) {
      logger.warn("[deep-link] Protocol handler registration failed", {
        scheme,
        reason: decision.reason,
        ...(defaultAppArgs ? { execPath: defaultAppArgs.execPath, entry: process.argv[1] } : {}),
      });
    } else {
      logger.info("[deep-link] Registered as the protocol handler", {
        scheme,
        reason: decision.reason,
      });
    }
  }
}

export function deliverPendingDeepLink(webContents: WebContents): void {
  // Requests addressed to another window stay queued for that window; requests without a target (cold start)
  // go to the first renderer that becomes ready.
  for (const path of rendererReadiness.markReady(webContents.id)) {
    webContents.send(PlatformChannels.OpenWorkspacePath, path);
  }
}

/** The renderer is navigating or reloading; hold open requests until it reports ready again. */
export function markDeepLinkRendererNotReady(webContentsId: number): void {
  rendererReadiness.markNotReady(webContentsId);
}

export function clearDeepLinkRoutesForWindow(windowId: number): void {
  rendererReadiness.clearWindow(windowId);
}
