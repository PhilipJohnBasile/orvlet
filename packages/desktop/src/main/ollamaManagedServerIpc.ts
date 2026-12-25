// IPC for the Ollama server Orvlet starts with chosen limits (specs/ollama-server-limits-row-626.md).
// Main validates every request; the renderer never names a path, address or variable.
import { BrowserWindow, ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import type { OllamaManagedServerStatus } from "@orvlet/shared/ollama-managed-server";
import type { OllamaManagedServer } from "./ollamaManagedServer.js";

/** Sends a status change to every window, so each Local models page and provider field agree. */
export function broadcastOllamaServerStatus(status: OllamaManagedServerStatus): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(PlatformChannels.OllamaServerStatusChanged, status);
  }
}

export function registerOllamaManagedServerIpc(server: OllamaManagedServer): void {
  // `status` and `start` parse their payloads (ollamaServerStatusRequestSchema,
  // ollamaServerStartRequestSchema) before anything runs.
  ipcMain.handle(PlatformChannels.OllamaServerGetStatus, (_event, payload: unknown) => server.status(payload));
  ipcMain.handle(PlatformChannels.OllamaServerStart, (_event, payload: unknown) => server.start(payload));
  ipcMain.handle(PlatformChannels.OllamaServerStop, () => server.stop());
}
