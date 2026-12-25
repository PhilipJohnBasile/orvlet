import { BrowserWindow, ipcMain } from "electron";
import {
  PlatformChannels,
  isTemporaryBrowserPartition,
  nonEmptyStringSchema,
  type BrowserTemporarySessionEndRequest,
  type BrowserTemporarySessionEndResult,
  type BrowserTemporarySessionOpenRequest,
  type BrowserTemporarySessionOpenResult,
  type BrowserTemporarySessionPromoteResult,
} from "@orvlet/shared";
import { getBrowserTemporarySessions } from "./browserTemporarySessions.js";

/**
 * Temporary signed-out browser sessions (specs/browser-use.md, "Temporary signed-out sessions").
 *
 * Main allocates a nonpersistent partition per explicit open and discards its storage when the
 * session ends. Nothing is imported and no tab ever falls back to another profile; keeping
 * sign-ins is a separate explicit cookie-only choice.
 */
export function registerBrowserTemporarySessionIpcHandlers(): void {
  ipcMain.handle(
    PlatformChannels.BrowserViewOpenTemporarySession,
    (event, payload: unknown): BrowserTemporarySessionOpenResult => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win || win.isDestroyed()) throw new Error("The browser window is unavailable.");
      const sessions = getBrowserTemporarySessions();
      if (!sessions) throw new Error("Temporary browser sessions are unavailable.");
      const request = parseTemporarySessionOpenRequest(payload);
      // When the window goes away (only a real close destroys its web contents), its temporary
      // signed-out sessions are over and their storage is discarded.
      if (!endTemporarySessionsOnWindowClosed.has(event.sender.id)) {
        endTemporarySessionsOnWindowClosed.add(event.sender.id);
        event.sender.once("destroyed", () => {
          void sessions.endForWindow(win.id).catch(() => undefined);
        });
      }
      return sessions.open({ ...request, windowId: win.id });
    },
  );

  ipcMain.handle(
    PlatformChannels.BrowserViewEndTemporarySession,
    async (event, payload: unknown): Promise<BrowserTemporarySessionEndResult> => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win || win.isDestroyed()) return { ended: false, reason: "window-mismatch" };
      const sessions = getBrowserTemporarySessions();
      if (!sessions) return { ended: false, reason: "unknown" };
      const request = parseTemporarySessionEndRequest(payload);
      return await sessions.end(request.partition, win.id);
    },
  );

  ipcMain.handle(
    PlatformChannels.BrowserTemporarySessionPromote,
    async (event, payload: unknown): Promise<BrowserTemporarySessionPromoteResult> => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win || win.isDestroyed()) {
        return { promoted: false, cookies: 0, reason: "window-mismatch" };
      }
      const sessions = getBrowserTemporarySessions();
      if (!sessions) return { promoted: false, cookies: 0, reason: "unknown" };
      const request = parseTemporarySessionEndRequest(payload);
      return await sessions.promoteCookies(request.partition, win.id);
    },
  );
}

const endTemporarySessionsOnWindowClosed = new Set<number>();

function parseTemporarySessionOpenRequest(payload: unknown): BrowserTemporarySessionOpenRequest {
  const record = (
    typeof payload === "object" && payload !== null && !Array.isArray(payload) ? payload : {}
  ) as Record<string, unknown>;
  const workspaceKey = nonEmptyStringSchema.parse(record.workspaceKey);
  const remoteSessionId =
    record.remoteSessionId === undefined
      ? undefined
      : nonEmptyStringSchema.parse(record.remoteSessionId);
  const sessionId =
    record.sessionId === undefined ? undefined : nonEmptyStringSchema.parse(record.sessionId);
  return {
    workspaceKey,
    ...(remoteSessionId ? { remoteSessionId } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

function parseTemporarySessionEndRequest(payload: unknown): BrowserTemporarySessionEndRequest {
  const record = (
    typeof payload === "object" && payload !== null && !Array.isArray(payload) ? payload : {}
  ) as Record<string, unknown>;
  const partition = nonEmptyStringSchema.parse(record.partition);
  if (!isTemporaryBrowserPartition(partition)) {
    throw new Error("The partition is not a temporary browser session.");
  }
  return { partition };
}
