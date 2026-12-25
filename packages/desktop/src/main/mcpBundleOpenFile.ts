import { BrowserWindow, ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import {
  createMcpBundleOpenFileQueue as createQueue,
  type McpBundleOpenFileQueue,
} from "./mcpBundleOpenFileQueue.js";

/**
 * MCP bundle files opened with Orvlet (Finder "Open With", double click, argv,
 * a second instance). Main only queues the paths; the focused window's renderer takes them and
 * shows the install dialog, where nothing is installed until the user presses Install
 * (specs/mcp-bundles.md).
 */

export { extractMcpBundlePathsFromArgv, isMcpBundleFilePath } from "./mcpBundleOpenFileQueue.js";

function notifyFocusedWindow(): void {
  const target =
    BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find((window) => !window.isDestroyed());
  if (!target || target.isDestroyed()) return;
  if (target.isMinimized()) target.restore();
  target.focus();
  target.webContents.send(PlatformChannels.McpBundleFilesOpened);
}

export function createMcpBundleOpenFileQueue(): McpBundleOpenFileQueue {
  return createQueue(notifyFocusedWindow);
}

export function registerMcpBundleOpenFileIpc(queue: McpBundleOpenFileQueue): void {
  ipcMain.handle(PlatformChannels.TakePendingMcpBundleFiles, () => queue.take());
}
