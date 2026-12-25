import { BrowserWindow, type UtilityProcess, type WebContents } from "electron";
import {
  DesktopWindowChannels,
  untrustedOpenTaskWindowRequestSchema,
  type UntrustedOpenTaskWindowRequest,
} from "@orvlet/shared";
import { resolveTaskWindowOwnerId } from "./desktopTaskWindowOwner.js";
import { admitLocalTaskWindowRequest, requestTaskWindowLookup } from "./desktopTaskWindowLookup.js";

export interface TaskWindowOpenContext {
  senderWindow: BrowserWindow;
  owner: BrowserWindow;
  host: UtilityProcess;
}

export function registerTaskWindowOpenIpc(
  ipcMain: {
    on(
      channel: string,
      listener: (event: { sender: WebContents }, payload: unknown) => void,
    ): unknown;
  },
  deps: {
    getWindowHost(webContentsId: number): UtilityProcess | undefined;
    isMainWindow(win: BrowserWindow): boolean;
    localWorkspacePaths(windowId: number): ReadonlySet<string>;
    ownerOfTaskWindow(windowId: number): number | null;
    logger: { warn(...args: unknown[]): void };
    acknowledgeView(sender: WebContents, payload: unknown): void;
    open(
      sender: WebContents,
      request: UntrustedOpenTaskWindowRequest,
      context: TaskWindowOpenContext,
    ): void;
  },
): void {
  const ownerIdFor = (senderWindowId: number | null) =>
    resolveTaskWindowOwnerId(senderWindowId, {
      ownerOfTaskWindow: deps.ownerOfTaskWindow,
      isMainWindow: (windowId) => {
        const candidate = BrowserWindow.fromId(windowId);
        return Boolean(candidate && !candidate.isDestroyed() && deps.isMainWindow(candidate));
      },
    });

  ipcMain.on(DesktopWindowChannels.TaskWindowViewApplied, (event, payload) =>
    deps.acknowledgeView(event.sender, payload),
  );
  ipcMain.on(DesktopWindowChannels.OpenTaskWindow, (event, payload) => {
    const result = untrustedOpenTaskWindowRequestSchema.safeParse(payload);
    if (!result.success) {
      deps.logger.warn("[task-window] invalid open request");
      return;
    }
    const sender = event.sender;
    const senderWindow = BrowserWindow.fromWebContents(sender);
    const ownerId = ownerIdFor(senderWindow?.id ?? null);
    const owner = ownerId == null ? null : BrowserWindow.fromId(ownerId);
    if (!senderWindow || sender.isDestroyed() || !owner || owner.isDestroyed()) return;
    const host = deps.getWindowHost(owner.webContents.id);
    if (!host) return;
    const ownerStillCurrent = () => {
      if (
        sender.isDestroyed() ||
        senderWindow.isDestroyed() ||
        owner.isDestroyed() ||
        BrowserWindow.fromWebContents(sender) !== senderWindow ||
        BrowserWindow.fromId(owner.id) !== owner ||
        !deps.isMainWindow(owner)
      )
        return false;
      return (
        ownerIdFor(senderWindow.id) === owner.id &&
        deps.getWindowHost(owner.webContents.id) === host
      );
    };
    void admitLocalTaskWindowRequest(result.data, {
      workspacePaths: () => deps.localWorkspacePaths(owner.id),
      lookupLocalTask: () => requestTaskWindowLookup(host, result.data),
      ownerStillCurrent,
    })
      .then((admitted) => {
        if (admitted && ownerStillCurrent())
          deps.open(sender, result.data, { senderWindow, owner, host });
      })
      .catch(() => {
        // A failed owner/Host lookup never creates a task window.
      });
  });
}
