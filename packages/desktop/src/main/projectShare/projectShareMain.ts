// Electron glue for member-scoped shared projects (specs/project-share-members-row1478.md): the host's
// IPC calls, the relay of member requests to the sharing window and its results, the per-task
// projections, window close and quit. Every channel is behind the IPC sender gate, and every renderer
// message is validated here.
import { networkInterfaces } from "node:os";
import { app, BrowserWindow, ipcMain } from "electron";
import { observeCreatedWindows } from "../observeCreatedWindows.js";
import {
  formatZodError,
  PlatformChannels,
  projectSharePersonRequestSchema,
  projectShareRemoveRequestSchema,
  projectShareResultSchema,
  projectShareRoleRequestSchema,
  projectShareTaskReportSchema,
} from "@orvlet/shared";
import { listRemoteControlInterfaces } from "../remoteControl/remoteControlNetwork.js";
import { ProjectShareController } from "./projectShareController.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

const TICK_MS = 15_000;

export function installProjectShare(options: { logger: Logger; listMainWindows: () => BrowserWindow[] }): { shutdown(): Promise<void> } {
  const { logger } = options;
  const mainWindow = (windowId: number): BrowserWindow | null => {
    const window = options.listMainWindows().find((candidate) => candidate.id === windowId);
    return window && !window.isDestroyed() && !window.webContents.isDestroyed() ? window : null;
  };
  const windowOf = (sender: Electron.WebContents): BrowserWindow | null => {
    const window = BrowserWindow.fromWebContents(sender);
    return window ? mainWindow(window.id) : null;
  };
  const requireWindow = (sender: Electron.WebContents): BrowserWindow => {
    const window = windowOf(sender);
    if (!window) throw new Error("Project sharing is available only in a main window.");
    return window;
  };

  let controller: ProjectShareController | null = null;
  const broadcast = () => {
    if (!controller) return;
    for (const window of options.listMainWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(PlatformChannels.ProjectShareStateChanged, controller.getState(window.id));
      }
    }
  };
  controller = new ProjectShareController({
    listInterfaces: () => listRemoteControlInterfaces(networkInterfaces()),
    now: Date.now,
    logger,
    onStateChanged: broadcast,
    sendRequest: (windowId, request) => {
      const window = mainWindow(windowId);
      if (!window) return false;
      window.webContents.send(PlatformChannels.ProjectShareRequest, request);
      return true;
    },
  });
  const control = controller;

  ipcMain.handle(PlatformChannels.ProjectShareGetState, (event) => control.getState(windowOf(event.sender)?.id ?? null));
  ipcMain.handle(PlatformChannels.ProjectShareStart, async (event, request: unknown) => control.start(requireWindow(event.sender).id, request));
  ipcMain.handle(PlatformChannels.ProjectShareStop, async (event) => {
    await control.stop();
    return control.getState(windowOf(event.sender)?.id ?? null);
  });
  ipcMain.handle(PlatformChannels.ProjectShareSetRole, async (event, request: unknown) => {
    const parsed = projectShareRoleRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error("Expected a member and a role.");
    const window = requireWindow(event.sender);
    await control.setRole(window.id, parsed.data.memberId, parsed.data.role);
    return control.getState(window.id);
  });
  ipcMain.handle(PlatformChannels.ProjectShareRemoveMember, async (event, request: unknown) => {
    const parsed = projectShareRemoveRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error("Expected a member.");
    const window = requireWindow(event.sender);
    await control.removeMember(window.id, parsed.data.memberId);
    return control.getState(window.id);
  });
  ipcMain.handle(PlatformChannels.ProjectShareSetPerson, async (event, request: unknown) => {
    const parsed = projectSharePersonRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error("Expected a member and a person.");
    const window = requireWindow(event.sender);
    await control.setPerson(window.id, parsed.data.memberId, parsed.data.personId);
    return control.getState(window.id);
  });
  ipcMain.handle(PlatformChannels.ProjectShareRenewCode, async (event) => {
    await control.renewCode();
    return control.getState(windowOf(event.sender)?.id ?? null);
  });
  ipcMain.on(PlatformChannels.ProjectSharePublishTask, (event, payload: unknown) => {
    const window = windowOf(event.sender);
    if (!window) return;
    const parsed = projectShareTaskReportSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn("[project-share] invalid task projection:", formatZodError(parsed.error));
      return;
    }
    control.publishTask(window.id, parsed.data);
  });
  ipcMain.on(PlatformChannels.ProjectShareResult, (event, payload: unknown) => {
    const window = windowOf(event.sender);
    if (!window) return;
    const parsed = projectShareResultSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn("[project-share] invalid result:", formatZodError(parsed.error));
      return;
    }
    control.resolve(window.id, parsed.data);
  });

  const stopObserving = observeCreatedWindows(app, (window) => {
    const windowId = window.id;
    window.once("closed", () => control.forgetWindow(windowId));
    window.webContents.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) control.forgetWindow(windowId);
    });
  });
  const timer = setInterval(() => {
    void control.tick().catch((error: unknown) => logger.warn("[project-share] housekeeping failed", error));
  }, TICK_MS);
  timer.unref();
  return {
    shutdown: async () => {
      stopObserving();
      clearInterval(timer);
      await control.shutdown();
    },
  };
}
