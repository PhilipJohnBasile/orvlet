// IPC for the VNC framebuffer preview (specs/vnc-framebuffer-preview.md). A session belongs to the
// web contents that connected it; it ends when that web contents is destroyed.
import { ipcMain, webContents as electronWebContents, type WebContents } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { isFramebufferKeyInput, isFramebufferPointerInput } from "@orvlet/shared/framebuffer";
import { createFramebufferSessions, type FramebufferSessions } from "./framebufferSessions.js";

export function registerFramebufferIpcHandlers(options: { logger?: { info(message: string): void } } = {}): FramebufferSessions {
  const watched = new Set<number>();
  const sessions = createFramebufferSessions({
    ...(options.logger ? { logger: options.logger } : {}),
    send: (ownerId, event) => {
      const target = electronWebContents.fromId(ownerId);
      if (target && !target.isDestroyed()) target.send(PlatformChannels.FramebufferEvent, event);
    },
  });
  const watch = (sender: WebContents) => {
    if (watched.has(sender.id)) return;
    watched.add(sender.id);
    const id = sender.id;
    sender.once("destroyed", () => {
      watched.delete(id);
      sessions.disconnectOwner(id);
    });
  };

  ipcMain.handle(PlatformChannels.FramebufferConnect, (event, request: unknown) => {
    watch(event.sender);
    return sessions.connect(event.sender.id, request);
  });
  ipcMain.handle(PlatformChannels.FramebufferDisconnect, (event, sessionId: unknown) => {
    if (typeof sessionId === "string") sessions.disconnect(event.sender.id, sessionId);
  });
  ipcMain.handle(PlatformChannels.FramebufferRefresh, (event, sessionId: unknown) => {
    if (typeof sessionId === "string") sessions.refresh(event.sender.id, sessionId);
  });
  ipcMain.on(PlatformChannels.FramebufferPointer, (event, input: unknown) => {
    if (isFramebufferPointerInput(input)) sessions.pointer(event.sender.id, input);
  });
  ipcMain.on(PlatformChannels.FramebufferAck, (event, input: unknown) => {
    const ack = input as { sessionId?: unknown; seq?: unknown } | null;
    if (ack && typeof ack.sessionId === "string" && Number.isSafeInteger(ack.seq)) {
      sessions.ack(event.sender.id, ack.sessionId, ack.seq as number);
    }
  });
  ipcMain.on(PlatformChannels.FramebufferKey, (event, input: unknown) => {
    if (isFramebufferKeyInput(input)) sessions.key(event.sender.id, input);
  });
  return sessions;
}
