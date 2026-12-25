// The Electron side of Orvlet as an optional default web browser (specs/default-web-browser.md): connects `open-url` /
// `open-file` events for http(s) links and HTML files to the window that shows them. Orvlet never registers itself as the
// default browser: the user chooses it in System Settings → Desktop & Dock → Default web browser.
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserWindow } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { isHttpUrlText, parseExternalWebTarget, routeExternalWebTarget, type ExternalWebLinkMode } from "./externalWebLinks.js";

export { isHttpUrlText, parseExternalWebTarget } from "./externalWebLinks.js";

export interface ExternalWebLinkRouterOptions {
  logger: { info(message: string): void; warn(message: string): void };
  resolveWindow(): BrowserWindow | null;
  ensureWindow(): Promise<void>;
  readMode(): Promise<ExternalWebLinkMode>;
  activate(window: BrowserWindow): void;
}

const RENDERER_READY_TIMEOUT_MS = 20_000;
/** A freshly created window answers its first navigation request once the page has loaded and the app shell has mounted. */
const SHELL_SETTLE_MS = 1_500;

export function createExternalWebLinkRouter(options: ExternalWebLinkRouterOptions) {
  return async (raw: string): Promise<boolean> =>
    await routeExternalWebTarget<BrowserWindow>(
      {
        mode: () => options.readMode().catch(() => "tab" as const),
        resolveWindow: options.resolveWindow,
        ensureWindow: options.ensureWindow,
        rendererReady: async (window) => {
          const until = Date.now() + RENDERER_READY_TIMEOUT_MS;
          while (Date.now() < until) {
            if (window.isDestroyed()) return false;
            if (!window.webContents.isLoading()) {
              await delay(window.webContents.getURL() ? SHELL_SETTLE_MS : 0);
              return !window.isDestroyed();
            }
            await delay(250);
          }
          return false;
        },
        activate: options.activate,
        openInBrowserPanel: (window, url) => window.webContents.send(PlatformChannels.OpenBrowserUrl, { url, disposition: "foreground-tab" }),
        startTaskWithPage: (window, url) => {
          window.webContents.send(PlatformChannels.NewTask);
          // The new task's draft exists after the renderer handled the command; the page then opens in its browser panel.
          setTimeout(() => {
            if (!window.isDestroyed()) window.webContents.send(PlatformChannels.OpenBrowserUrl, { url, disposition: "foreground-tab" });
          }, 800);
        },
        log: (message) => options.logger.info(message),
      },
      parseExternalWebTarget(raw),
    );
}
