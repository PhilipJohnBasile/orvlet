// Electron glue for live session sharing (specs/collab.md): the host's IPC calls, the per-window
// relay of the shared task's projection and guest prompts, window close and quit. Every channel is
// behind the IPC sender gate, and every renderer message is validated here.
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, ipcMain } from "electron";
import { observeCreatedWindows } from "../observeCreatedWindows.js";
import {
  collabGuestPermissionRequestSchema,
  collabGuestPromptResultSchema,
  collabGuestRemoveRequestSchema,
  collabInboxHoldResultSchema,
  collabGuestRoleRequestSchema,
  collabHostMessageSchema,
  collabPeerJoinRequestSchema,
  collabPeerPostRequestSchema,
  collabTaskReportSchema,
  formatZodError,
  PlatformChannels,
} from "@orvlet/shared";
import { listRemoteControlInterfaces } from "../remoteControl/remoteControlNetwork.js";
import { CollabController } from "./collabController.js";
import { CollabPeerClient } from "./collabPeerClient.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

const TICK_MS = 15_000;

export function installCollab(options: {
  logger: Logger;
  /** The main application windows, front to back. */
  listMainWindows: () => BrowserWindow[];
}): { shutdown(): Promise<void> } {
  const { logger } = options;
  const mainWindow = (windowId: number): BrowserWindow | null => {
    const window = options.listMainWindows().find((candidate) => candidate.id === windowId);
    return window && !window.isDestroyed() && !window.webContents.isDestroyed() ? window : null;
  };
  const windowOf = (sender: Electron.WebContents): BrowserWindow | null => {
    const window = BrowserWindow.fromWebContents(sender);
    return window ? mainWindow(window.id) : null;
  };

  let controller: CollabController | null = null;
  const broadcast = () => {
    if (!controller) return;
    for (const window of options.listMainWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(PlatformChannels.CollabStateChanged, controller.getState(window.id));
      }
    }
  };
  controller = new CollabController({
    listInterfaces: () => listRemoteControlInterfaces(networkInterfaces()),
    now: Date.now,
    logger,
    onStateChanged: broadcast,
    sendGuestPrompt: (windowId, prompt) => {
      const window = mainWindow(windowId);
      if (!window) return false;
      window.webContents.send(PlatformChannels.CollabGuestPrompt, prompt);
      return true;
    },
    sendDocToHost: (windowId, payload) => {
      const window = mainWindow(windowId);
      if (!window) return false;
      window.webContents.send(PlatformChannels.CollabDocFromGuest, payload);
      return true;
    },
    sendInboxUpload: (windowId, upload) => {
      const window = mainWindow(windowId);
      if (!window) return false;
      window.webContents.send(PlatformChannels.CollabInboxUpload, upload);
      return true;
    },
    cancelInboxUpload: (windowId, cancel) => {
      const window = mainWindow(windowId);
      if (!window) return false;
      window.webContents.send(PlatformChannels.CollabInboxCancel, cancel);
      return true;
    },
    // Built by tsup next to out/main (specs/collab-coediting.md); absent in builds without it.
    loadCoeditScript: async () => {
      const path = join(dirname(fileURLToPath(import.meta.url)), "../collab-guest/coedit.global.js");
      return readFile(path, "utf8").catch(() => {
        logger.warn("[collab] the co-editing page script is missing from this build");
        return null;
      });
    },
  });
  const control = controller;
  const requireWindow = (sender: Electron.WebContents): BrowserWindow => {
    const window = windowOf(sender);
    if (!window) throw new Error("Sharing is available only in a main window.");
    return window;
  };

  ipcMain.handle(PlatformChannels.CollabGetState, (event) => control.getState(windowOf(event.sender)?.id ?? null));
  ipcMain.handle(PlatformChannels.CollabStart, async (event, request: unknown) =>
    control.start(requireWindow(event.sender).id, request),
  );
  ipcMain.handle(PlatformChannels.CollabStop, async (event) => {
    await control.stop();
    return control.getState(windowOf(event.sender)?.id ?? null);
  });
  // Per-guest host actions (specs/collab-coediting-multi-guest-row1247.md): only the sharing window,
  // and only for the exact guest id the host selected.
  ipcMain.handle(PlatformChannels.CollabSetAllowPrompts, async (event, request: unknown) => {
    const parsed = collabGuestPermissionRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error("Expected a guest and a boolean.");
    const window = requireWindow(event.sender);
    await control.setAllowPrompts(window.id, parsed.data.guestId, parsed.data.allow);
    return control.getState(window.id);
  });
  ipcMain.handle(PlatformChannels.CollabRemoveGuest, async (event, request: unknown) => {
    const parsed = collabGuestRemoveRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error("Expected a guest.");
    const window = requireWindow(event.sender);
    await control.removeGuest(window.id, parsed.data.guestId);
    return control.getState(window.id);
  });
  ipcMain.handle(PlatformChannels.CollabRenewCode, async (event) => {
    await control.renewCode();
    return control.getState(windowOf(event.sender)?.id ?? null);
  });
  // Group conversations (specs/collab-group-conversation-row1477.md).
  ipcMain.handle(PlatformChannels.CollabSetGuestRole, async (event, request: unknown) => {
    const parsed = collabGuestRoleRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error("Expected a guest and a role.");
    const window = requireWindow(event.sender);
    await control.setGuestRole(window.id, parsed.data.guestId, parsed.data.role);
    return control.getState(window.id);
  });
  ipcMain.handle(PlatformChannels.CollabPostHostMessage, (event, request: unknown) => {
    const parsed = collabHostMessageSchema.safeParse(request);
    if (!parsed.success) throw new Error("Write a message of at most 2000 characters.");
    const window = requireWindow(event.sender);
    if (!control.postHostMessage(window.id, parsed.data.text)) throw new Error("Only the window that shares the task can write to the group.");
    return control.getState(window.id);
  });
  ipcMain.handle(PlatformChannels.CollabAttachmentText, (event, attachmentId: unknown) => {
    const window = requireWindow(event.sender);
    return typeof attachmentId === "string" && attachmentId.length <= 64 ? control.attachmentText(window.id, attachmentId) : null;
  });

  // This Orvlet joining another host's conversation: one pinned join for the app, owned by the
  // window that started it; it ends when that window closes.
  let peerWindowId: number | null = null;
  const peer = new CollabPeerClient({
    logger,
    onStateChanged: (state) => {
      const window = peerWindowId === null ? null : mainWindow(peerWindowId);
      window?.webContents.send(PlatformChannels.CollabPeerStateChanged, state);
    },
  });
  ipcMain.handle(PlatformChannels.CollabPeerGetState, (event) =>
    windowOf(event.sender)?.id === peerWindowId ? peer.getState() : { status: "idle", host: null, guest: null, view: null, error: null },
  );
  ipcMain.handle(PlatformChannels.CollabPeerJoin, async (event, request: unknown) => {
    const parsed = collabPeerJoinRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error("Paste an invitation.");
    peerWindowId = requireWindow(event.sender).id;
    return peer.join(parsed.data.invitation, parsed.data.name);
  });
  const requirePeerWindow = (sender: Electron.WebContents) => {
    if (requireWindow(sender).id !== peerWindowId) throw new Error("This window has not joined a shared conversation.");
  };
  ipcMain.handle(PlatformChannels.CollabPeerPost, async (event, request: unknown) => {
    requirePeerWindow(event.sender);
    const parsed = collabPeerPostRequestSchema.safeParse(request);
    if (!parsed.success) return { ok: false, error: "That message is not valid." };
    return peer.post(parsed.data.text, parsed.data.attachment);
  });
  ipcMain.handle(PlatformChannels.CollabPeerAttachment, async (event, attachmentId: unknown) => {
    requirePeerWindow(event.sender);
    return typeof attachmentId === "string" && attachmentId.length <= 64 ? peer.attachment(attachmentId) : null;
  });
  ipcMain.handle(PlatformChannels.CollabPeerLeave, async (event) => {
    requirePeerWindow(event.sender);
    await peer.leave();
    return peer.getState();
  });

  ipcMain.on(PlatformChannels.CollabPublishTask, (event, payload: unknown) => {
    const window = windowOf(event.sender);
    if (!window) return;
    const parsed = collabTaskReportSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn("[collab] invalid task projection:", formatZodError(parsed.error));
      return;
    }
    control.publishTask(window.id, parsed.data);
  });
  ipcMain.on(PlatformChannels.CollabGuestPromptResult, (event, payload: unknown) => {
    const window = windowOf(event.sender);
    if (!window) return;
    const parsed = collabGuestPromptResultSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn("[collab] invalid prompt result:", formatZodError(parsed.error));
      return;
    }
    control.resolvePrompt(window.id, parsed.data);
  });
  ipcMain.on(PlatformChannels.CollabInboxHoldResult, (event, payload: unknown) => {
    const window = windowOf(event.sender);
    if (!window) return;
    const parsed = collabInboxHoldResultSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn("[collab] invalid inbox result:", formatZodError(parsed.error));
      return;
    }
    control.resolveInboxHold(window.id, parsed.data);
  });

  ipcMain.handle(PlatformChannels.CollabDocOpen, (event, request: unknown) => {
    const window = windowOf(event.sender);
    return window ? control.openDoc(window.id, request) : false;
  });
  ipcMain.on(PlatformChannels.CollabDocClose, (event, request: unknown) => {
    const window = windowOf(event.sender);
    if (window) control.closeDoc(window.id, request);
  });
  ipcMain.on(PlatformChannels.CollabDocToGuest, (event, payload: unknown) => {
    const window = windowOf(event.sender);
    if (window && !control.docToGuest(window.id, payload)) logger.warn("[collab] co-editing message refused");
  });

  const stopObserving = observeCreatedWindows(app, (window) => {
    const windowId = window.id;
    window.once("closed", () => {
      control.forgetWindow(windowId);
      if (peerWindowId === windowId) {
        peerWindowId = null;
        void peer.leave();
      }
    });
    // A reload of the sharing window loses its lease; sharing ends rather than going stale.
    window.webContents.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) control.forgetWindow(windowId);
    });
  });

  const timer = setInterval(() => {
    void control.tick().catch((error: unknown) => logger.warn("[collab] housekeeping failed", error));
  }, TICK_MS);
  timer.unref();

  return {
    shutdown: async () => {
      stopObserving();
      clearInterval(timer);
      await Promise.all([control.shutdown(), peer.leave()]);
    },
  };
}
