// IPC for the built-in browser's "Keep cookies" option (specs/browser-pane-refresh-2026-10.md, row 1897).
import { BrowserWindow, ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import type { BrowserCookiePolicy } from "./browserCookiePolicy.js";

export function broadcastBrowserKeepCookiesChanged(keepCookies: boolean): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(PlatformChannels.BrowserKeepCookiesChanged, keepCookies);
  }
}

export function registerBrowserCookiePolicyIpcHandlers(
  policyOrPromise: BrowserCookiePolicy | Promise<BrowserCookiePolicy>,
): void {
  const policyPromise = Promise.resolve(policyOrPromise);
  ipcMain.handle(PlatformChannels.BrowserKeepCookiesGet, async () => (await policyPromise).get());
  ipcMain.handle(PlatformChannels.BrowserKeepCookiesSet, async (_event, keepCookies: unknown) => {
    const policy = await policyPromise;
    if (typeof keepCookies !== "boolean") return policy.get();
    await policy.set(keepCookies);
    return policy.get();
  });
}
