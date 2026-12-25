/**
 * Temporary chats per window (specs/temporary-chat.md). Main keeps only a count per renderer so the
 * quit confirmation can say that temporary chats will be discarded; the chats themselves live in the
 * window's agent, which purges them when it shuts down.
 */
import { ipcMain, webContents, type WebContents } from "electron";
import { PlatformChannels } from "@orvlet/shared";

const countByWebContentsId = new Map<number, number>();
const sessionsByWebContentsId = new Map<number, Set<string>>();
const watched = new Set<number>();

function watch(sender: WebContents): void {
  const id = sender.id;
  if (watched.has(id) || sender.isDestroyed()) return;
  watched.add(id);
  sender.once("destroyed", () => {
    countByWebContentsId.delete(id);
    sessionsByWebContentsId.delete(id);
    watched.delete(id);
  });
}

export function registerTemporaryChatCountIpc(): void {
  ipcMain.on(PlatformChannels.SetTemporaryChatCount, (event, count: unknown) => {
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || count > 10_000) return;
    const id = event.sender.id;
    if (count === 0) countByWebContentsId.delete(id);
    else countByWebContentsId.set(id, count);
    watch(event.sender);
  });
  ipcMain.on(PlatformChannels.SetTemporaryChatSessions, (event, sessionIds: unknown) => {
    if (!Array.isArray(sessionIds) || sessionIds.length > 10_000) return;
    const ids = sessionIds.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 256);
    if (ids.length === 0) sessionsByWebContentsId.delete(event.sender.id);
    else sessionsByWebContentsId.set(event.sender.id, new Set(ids));
    watch(event.sender);
  });
}

/** Whether a task is a temporary chat of a live window (its browser tabs are private). */
export function isTemporaryChatSession(sessionId: string | undefined): boolean {
  if (!sessionId) return false;
  for (const [id, sessions] of sessionsByWebContentsId) {
    if (!webContents.fromId(id)) {
      sessionsByWebContentsId.delete(id);
      continue;
    }
    if (sessions.has(sessionId)) return true;
  }
  return false;
}

/** Temporary chats across live windows. */
export function getTemporaryChatCount(): number {
  let total = 0;
  for (const [id, count] of countByWebContentsId) {
    if (webContents.fromId(id)) total += count;
    else countByWebContentsId.delete(id);
  }
  return total;
}
