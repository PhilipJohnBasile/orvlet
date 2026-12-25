// Per-window Remote Control relay IPC listeners (specs/remote-control.md).
import { type BrowserWindow, ipcMain } from "electron";
import {
  formatZodError,
  PlatformChannels,
  remoteControlActionResultSchema,
  remoteControlArtifactResultSchema,
  remoteControlStartResultSchema,
  remoteControlTaskDetailReportSchema,
  remoteControlTaskListSchema,
} from "@orvlet/shared";
import type { RemoteControlRelay } from "./remoteControlRelay.js";

export function registerRemoteControlRelayIpc(options: {
  relay: RemoteControlRelay;
  windowOf: (sender: Electron.WebContents) => BrowserWindow | null;
  logger: { warn: (...args: unknown[]) => void };
}): void {
  const { relay, windowOf, logger } = options;
  const reportedWindows = new Set<number>();

  ipcMain.on(PlatformChannels.RemoteControlPublishTasks, (event, payload: unknown) => {
    const window = windowOf(event.sender);
    if (!window || !relay.isActive()) return;
    const parsed = remoteControlTaskListSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn("[remote-control] invalid task list:", formatZodError(parsed.error));
      return;
    }
    relay.publishTasks(window.id, parsed.data.tasks, {
      startTargets: parsed.data.startTargets,
      models: parsed.data.models,
      openWorkspaces: parsed.data.openWorkspaces,
      limits: parsed.data.limits,
      ...(parsed.data.peerThreads ? { peerThreads: parsed.data.peerThreads } : {}),
    });
    if (!reportedWindows.has(window.id)) {
      reportedWindows.add(window.id);
      window.once("closed", () => reportedWindows.delete(window.id));
      relay.pushWindowStates();
    }
  });

  ipcMain.on(PlatformChannels.RemoteControlPublishTaskDetail, (event, payload: unknown) => {
    const window = windowOf(event.sender);
    if (!window) return;
    const parsed = remoteControlTaskDetailReportSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn("[remote-control] invalid task projection:", formatZodError(parsed.error));
      return;
    }
    relay.publishDetail(window.id, parsed.data);
  });

  ipcMain.on(PlatformChannels.RemoteControlActionResult, (event, payload: unknown) => {
    const window = windowOf(event.sender);
    if (!window) return;
    const parsed = remoteControlActionResultSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn("[remote-control] invalid action result:", formatZodError(parsed.error));
      return;
    }
    relay.resolveAction(window.id, parsed.data);
  });

  ipcMain.on(PlatformChannels.RemoteControlStartResult, (event, payload: unknown) => {
    const window = windowOf(event.sender);
    if (!window) return;
    const parsed = remoteControlStartResultSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn("[remote-control] invalid start result:", formatZodError(parsed.error));
      return;
    }
    relay.resolveStart(window.id, parsed.data);
  });

  ipcMain.on(PlatformChannels.RemoteControlArtifactResult, (event, payload: unknown) => {
    const window = windowOf(event.sender);
    if (!window) return;
    const parsed = remoteControlArtifactResultSchema.safeParse(payload);
    if (!parsed.success) {
      logger.warn("[remote-control] invalid artifact result:", formatZodError(parsed.error));
      return;
    }
    relay.resolveArtifact(window.id, parsed.data);
  });
}
