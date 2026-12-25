// Browser memory in Electron Main (specs/browser-memory.md): builds the service, applies settings,
// observes the built-in browser's guest pages and exposes status, the list and deletion.
import { BrowserWindow, ipcMain, type WebContents } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { browserMemorySettingsFrom, type BrowserMemoryStatus } from "@orvlet/shared/browser-memory";
import { browserMemoryStoreDir } from "@orvlet/shared/browser-memory-node";
import { isTemporaryChatSession } from "../temporaryChatRegistry.js";
import { createBrowserMemoryService, type BrowserMemoryService } from "./browserMemoryService.js";
import {
  createIdleWebContentsReclaimController,
  type IdleWebContentsReclaimController,
} from "./idleWebContentsReclaim.js";

/** What Main needs to know about a guest: whether the user controls it and its task. */
export interface BrowserMemoryGuestOwners {
  isUserControlledGuest(webContentsId: number): boolean;
  getTabOwnerByWebContentsId(webContentsId: number): { sessionId: string } | null;
}

// Runs in an isolated world: the page cannot see or change this script's variables.
const READ_TEXT = "(() => { const body = document.body; return body ? String(body.innerText || '').slice(0, 20000) : ''; })()";
const ISOLATED_WORLD_ID = 1019;

export interface DesktopBrowserMemory {
  service: BrowserMemoryService;
  idleReclaim: IdleWebContentsReclaimController;
  /** Starts remembering eligible pages of a newly attached built-in browser guest. */
  observeGuest(guest: WebContents): void;
  applySettings(settings: Parameters<typeof browserMemorySettingsFrom>[0]): void;
}

let current: BrowserMemoryService | null = null;

/** The running service, for "Clear all browsing data" (specs/browser-memory.md). */
export function getBrowserMemoryService(): BrowserMemoryService | null {
  return current;
}

export function createDesktopBrowserMemory(options: {
  dataRoot: () => string;
  owners: () => BrowserMemoryGuestOwners | null;
  logger: { warn(message: string): void };
}): DesktopBrowserMemory {
  const service = createBrowserMemoryService({
    storeDir: () => browserMemoryStoreDir(options.dataRoot()),
    onStatus: (status) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send(PlatformChannels.BrowserMemoryStatusChanged, status);
      }
    },
    logger: options.logger,
  });
  const idleReclaim = createIdleWebContentsReclaimController({
    isActiveAgentGuest: (id) => {
      const owners = options.owners();
      return owners !== null && owners.getTabOwnerByWebContentsId(id) !== null && !owners.isUserControlledGuest(id);
    },
    logger: options.logger,
  });
  const managedService: BrowserMemoryService = {
    ...service,
    dispose() {
      idleReclaim.dispose();
      service.dispose();
    },
  };
  current = managedService;
  ipcMain.handle(PlatformChannels.BrowserMemoryGetStatus, (): BrowserMemoryStatus => service.status());
  ipcMain.handle(PlatformChannels.BrowserMemoryList, () => service.list());
  ipcMain.handle(PlatformChannels.BrowserMemoryDeleteEntry, (_event, id: unknown) => (typeof id === "string" && id.length <= 64 ? service.deleteEntry(id) : 0));
  ipcMain.handle(PlatformChannels.BrowserMemoryDeleteSite, (_event, origin: unknown) =>
    typeof origin === "string" && origin.length <= 512 ? service.deleteSite(origin) : 0,
  );
  ipcMain.handle(PlatformChannels.BrowserMemoryDeleteAll, () => service.deleteAll());

  const observed = new WeakSet<WebContents>();
  const record = (guest: WebContents) => {
    if (guest.isDestroyed()) return;
    const owners = options.owners();
    const id = guest.id;
    void service
      .recordVisit({
        url: guest.getURL(),
        userControlled: owners?.isUserControlledGuest(id) ?? false,
        privateSession: isTemporaryChatSession(owners?.getTabOwnerByWebContentsId(id)?.sessionId),
        read: async () => {
          if (guest.isDestroyed()) throw new Error("the page closed");
          const results = (await guest.executeJavaScriptInIsolatedWorld(ISOLATED_WORLD_ID, [{ code: READ_TEXT }])) as unknown;
          return { title: guest.getTitle(), text: typeof results === "string" ? results : "" };
        },
      })
      .catch((error: unknown) => options.logger.warn(`[browser-memory] visit failed: ${error instanceof Error ? error.message : String(error)}`));
  };

  return {
    service: managedService,
    idleReclaim,
    observeGuest(guest) {
      if (observed.has(guest)) return;
      observed.add(guest);
      idleReclaim.observe(guest);
      guest.on("did-finish-load", () => record(guest));
      guest.on("did-navigate-in-page", (_event, _url, isMainFrame) => {
        if (isMainFrame) record(guest);
      });
    },
    applySettings(settings) {
      void service.applySettings(browserMemorySettingsFrom(settings));
    },
  };
}
