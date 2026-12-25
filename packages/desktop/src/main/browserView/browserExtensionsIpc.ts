/**
 * Settings → Browser → Extensions routes (specs/browser-use.md, "Browser management"). Adding asks
 * the user for the folder in Main, so a renderer never names a path to load.
 */
import { BrowserWindow, dialog, type IpcMain } from "electron";
import {
  PlatformChannels,
  browserExtensionPathRequestSchema,
  browserExtensionSetEnabledRequestSchema,
  type BrowserExtensionsAddResult,
} from "@orvlet/shared";
import type { BrowserExtensions } from "./browserExtensions.js";

export function registerBrowserExtensionsIpc(ipcMain: IpcMain, extensions: BrowserExtensions): void {
  ipcMain.handle(PlatformChannels.BrowserExtensionsList, () => extensions.state());
  ipcMain.handle(PlatformChannels.BrowserExtensionsAdd, async (event): Promise<BrowserExtensionsAddResult> => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const options = {
      title: "Load an unpacked extension",
      buttonLabel: "Load extension",
      properties: ["openDirectory" as const],
    };
    const picked = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    const folder = picked.canceled ? undefined : picked.filePaths[0];
    if (!folder) return { ok: false, canceled: true, state: extensions.state() };
    return await extensions.add(folder);
  });
  ipcMain.handle(PlatformChannels.BrowserExtensionsSetEnabled, async (_event, payload: unknown) => {
    const parsed = browserExtensionSetEnabledRequestSchema.safeParse(payload);
    return parsed.success ? await extensions.setEnabled(parsed.data.path, parsed.data.enabled) : extensions.state();
  });
  ipcMain.handle(PlatformChannels.BrowserExtensionsRemove, async (_event, payload: unknown) => {
    const parsed = browserExtensionPathRequestSchema.safeParse(payload);
    return parsed.success ? await extensions.remove(parsed.data.path) : extensions.state();
  });
}
