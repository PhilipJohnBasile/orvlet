import { BrowserWindow, ipcMain, webContents, type IpcMainInvokeEvent, type Session, type WebContents } from "electron";
import {
  ORVLET_LOCAL_PREVIEW_SCHEME,
  setActiveBrowserLocalPreviewResolver,
} from "../embeddedBrowserNavigationPolicy.js";
import type { BrowserLocalPreviewContract, BrowserLocalPreviewOptions } from "./contract.js";
import { createBrowserLocalPreview } from "./preview.js";

export const BROWSER_LOCAL_PREVIEW_LOAD_URL_CHANNEL = "orvlet:browser-view-load-url";
const RESOURCES_CHANNEL = "orvlet:browser-local-preview-resources";
export const BROWSER_LOCAL_PREVIEW_REVOKE_DIR_CHANNEL = "orvlet:browser-local-preview-revoke";

export interface BrowserLocalPreviewInstallOptions extends BrowserLocalPreviewOptions {
  /** Optional custom preview instance (primarily for testing). */
  preview?: BrowserLocalPreviewContract;
}

export interface BrowserLocalPreviewInstallation {
  preview: BrowserLocalPreviewContract;
  dispose(): void;
}

const ALLOWED_LOAD_URL_PROTOCOLS = new Set([
  "about:",
  "data:",
  "file:",
  "http:",
  "https:",
  `${ORVLET_LOCAL_PREVIEW_SCHEME}:`,
]);

/**
 * Installs the signed `orvlet-local-preview:` handler on the embedded browser session, blocks raw
 * `file:` protocol requests on that session, activates the signed preview navigation policy, and
 * registers owner-validated navigation and directory-revocation IPC handlers.
 */
export function installBrowserLocalPreview(
  browserSession: Session,
  options: BrowserLocalPreviewInstallOptions = {},
): BrowserLocalPreviewInstallation {
  // Block raw file:// first so an initialization failure can never fall back to unrestricted file access.
  browserSession.protocol.handle("file", () => Response.error());
  const preview = options.preview ?? createBrowserLocalPreview(options);
  browserSession.protocol.handle(ORVLET_LOCAL_PREVIEW_SCHEME, (request) =>
    preview.respond(request),
  );
  setActiveBrowserLocalPreviewResolver(preview);

  function ownedGuest(event: IpcMainInvokeEvent, webContentsId: number) {
    const win = BrowserWindow.fromWebContents(event.sender);
    const guest = webContents.fromId(webContentsId);
    if (
      !win ||
      win.isDestroyed() ||
      win.webContents !== event.sender ||
      event.senderFrame !== event.sender.mainFrame ||
      !guest ||
      guest.isDestroyed() ||
      guest.hostWebContents !== event.sender ||
      guest.session !== browserSession
    ) {
      throw new Error("Browser navigation owner mismatch.");
    }
    return guest;
  }

  ipcMain.removeHandler(RESOURCES_CHANNEL);
  ipcMain.handle(RESOURCES_CHANNEL, (event, payload: unknown) => {
    if (!payload || typeof payload !== "object" || !("webContentsId" in payload)
      || typeof payload.webContentsId !== "number" || !Number.isSafeInteger(payload.webContentsId)
      || payload.webContentsId <= 0 || !("urls" in payload) || !Array.isArray(payload.urls)
      || payload.urls.length > 512 || payload.urls.some(value => typeof value !== "string" || value.length > 8192)) {
      return [];
    }
    const guest = ownedGuest(event, payload.webContentsId);
    return preview.verifiedResources?.(guest.getURL(), payload.urls) ?? [];
  });

  const generations = new WeakMap<WebContents, number>();
  ipcMain.removeHandler(BROWSER_LOCAL_PREVIEW_LOAD_URL_CHANNEL);
  ipcMain.handle(BROWSER_LOCAL_PREVIEW_LOAD_URL_CHANNEL, async (event, payload: unknown) => {
    if (
      !payload ||
      typeof payload !== "object" ||
      !("webContentsId" in payload) ||
      !("url" in payload) ||
      typeof payload.webContentsId !== "number" ||
      !Number.isSafeInteger(payload.webContentsId) ||
      payload.webContentsId <= 0 ||
      typeof payload.url !== "string"
    ) {
      throw new TypeError("Invalid browser navigation request.");
    }
    const guest = ownedGuest(event, payload.webContentsId);
    let protocol: string;
    try {
      protocol = new URL(payload.url).protocol;
    } catch {
      throw new Error("Invalid browser navigation URL.");
    }
    if (!ALLOWED_LOAD_URL_PROTOCOLS.has(protocol)) {
      throw new Error("Unsupported browser navigation URL.");
    }

    const generation = (generations.get(guest) ?? 0) + 1;
    generations.set(guest, generation);
    const isCurrent = () => !guest.isDestroyed() && generations.get(guest) === generation;
    try {
      const targetUrl = await preview.resolveNavigation(payload.url);
      if (isCurrent()) {
        await guest.loadURL(targetUrl);
      }
    } catch (error) {
      if (isCurrent()) {
        if (protocol === "file:") throw new Error("The local HTML preview could not be opened.");
        throw error;
      }
    }
  });

  ipcMain.removeHandler(BROWSER_LOCAL_PREVIEW_REVOKE_DIR_CHANNEL);
  ipcMain.handle(BROWSER_LOCAL_PREVIEW_REVOKE_DIR_CHANNEL, async (event, payload: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (
      !win ||
      win.isDestroyed() ||
      win.webContents !== event.sender ||
      event.senderFrame !== event.sender.mainFrame
    ) {
      return { revoked: false };
    }
    if (!payload || typeof payload !== "object" || typeof (payload as { rootDir?: unknown }).rootDir !== "string") {
      return { revoked: false };
    }
    const rootDir = (payload as { rootDir: string }).rootDir.trim();
    if (!rootDir) return { revoked: false };
    const revoked = await preview.revokeDirectory(rootDir);
    return { revoked };
  });

  return {
    preview,
    dispose() {
      ipcMain.removeHandler(RESOURCES_CHANNEL);
      preview.revokeAll();
      setActiveBrowserLocalPreviewResolver(null);
      ipcMain.removeHandler(BROWSER_LOCAL_PREVIEW_LOAD_URL_CHANNEL);
      ipcMain.removeHandler(BROWSER_LOCAL_PREVIEW_REVOKE_DIR_CHANNEL);
    },
  };
}
