// IPC for the activity timeline (specs/browser-pane-refresh-2026-10.md, row 1829). Only main and
// task windows may read or change it; the policy patch and the delete scope are validated here.
import { BrowserWindow, ipcMain } from "electron";
import { PlatformChannels, parseActivityDeleteScope, type ActivityPolicy } from "@orvlet/shared";
import type { ActivityTimelineService } from "./activityTimelineService.js";

export function broadcastActivityTimelineChanged(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(PlatformChannels.ActivityTimelineChanged);
  }
}

export function registerActivityTimelineIpc(
  serviceOrPromise: ActivityTimelineService | Promise<ActivityTimelineService>,
  allowedSenderIds: () => ReadonlySet<number>,
): void {
  const servicePromise = Promise.resolve(serviceOrPromise);
  const allowed = (senderId: number): boolean => allowedSenderIds().has(senderId);
  ipcMain.handle(PlatformChannels.ActivityTimelineView, async (event, query: unknown) => {
    if (!allowed(event.sender.id)) throw new Error("not allowed");
    const service = await servicePromise;
    const q = typeof query === "object" && query !== null ? (query as { text?: unknown; limit?: unknown }) : {};
    return service.view({
      ...(typeof q.text === "string" ? { text: q.text.slice(0, 200) } : {}),
      ...(typeof q.limit === "number" && Number.isFinite(q.limit) ? { limit: Math.min(500, Math.max(1, Math.floor(q.limit))) } : {}),
    });
  });
  ipcMain.handle(PlatformChannels.ActivityTimelineSetPolicy, async (event, patch: unknown) => {
    if (!allowed(event.sender.id)) throw new Error("not allowed");
    const service = await servicePromise;
    if (typeof patch !== "object" || patch === null) return service.state();
    return service.setPolicy(patch as Partial<ActivityPolicy>);
  });
  ipcMain.handle(PlatformChannels.ActivityTimelineDelete, async (event, scope: unknown) => {
    if (!allowed(event.sender.id)) throw new Error("not allowed");
    const service = await servicePromise;
    const parsed = parseActivityDeleteScope(scope);
    if (!parsed) throw new Error("Invalid delete scope.");
    return service.delete(parsed);
  });
}
