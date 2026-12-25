import type { IStorageService } from "@orvlet/services";
/**
 * Resource Manager "Save" tab main-side link: main holds the only StorageService instance (the Worker thread is running,
 * the command page is exposed through ipc invoke; progress is pushed to the resource manager window that started the request; closing the window cancels the scan.
 * That is why it is put in main rather than Window Host: the window is not designed for RPC (see preload/resourceManager.ts),
 * and scanning is only filesystem-heavy; running in worker_threads will not block the main event loop.
 */
import { app, BrowserWindow, ipcMain, shell, type IpcMainInvokeEvent, type WebContents } from "electron";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve } from "node:path";
import {
  ORVLET_VERSION,
  PlatformChannels,
  type StorageCleanRequest,
  type StorageCleanupRunRequest,
  type StorageRootSpec,
} from "@orvlet/shared";
import { resolveOrvletBuiltinClientPlatform } from "@orvlet/provider-node";
import {
  createFsStorageCleaner,
  createGitWorktreeService,
  createOrphanedWorktreeAdapter,
  createStorageRootsResolver,
  createStorageService,
  getDataBaseDir,
} from "@orvlet/services/node";
import { getBrowserTaskProfiles } from "./browserTaskProfiles.js";
import { logger } from "./logger.js";
import { createStorageScanWorkerRunner } from "./storageScanWorkerClient.js";

let service: IStorageService | null = null;
let latestJobId: string | null = null;
let subscriber: WebContents | null = null;
/** Set when Settings → Data & storage asks to review a cleanup; the Resource Manager consumes it once. */
let pendingCleanupIntent = false;

export function requestStorageCleanupReview(): void {
  pendingCleanupIntent = true;
}
const rootsResolver = createStorageRootsResolver({ getHomeDir: homedir, getDataBaseDir });

function getService(): IStorageService {
  if (service) return service;
  service = createStorageService({
    roots: rootsResolver,
    scanRunner: createStorageScanWorkerRunner(),
    cleaner: createFsStorageCleaner(),
    // Stateless use of the worktree service: read-only orphan listing and the same checked removal the
    // Host offers (specs/storage-cleanup.md, specs/worktrees.md). Main keeps no worktree state.
    worktrees: createOrphanedWorktreeAdapter(createGitWorktreeService()),
    // Released per-task browser profiles (specs/browser-use.md, "Browser profiles"); Main owns them.
    browserProfiles: {
      listReleasedBrowserProfiles: async () =>
        (await getBrowserTaskProfiles()?.listReleased()) ?? [],
      removeReleasedBrowserProfile: async (directory) =>
        (await getBrowserTaskProfiles()?.removeReleased(directory)) ?? {
          removed: false,
          message: "Browser profiles are unavailable.",
        },
    },
    appVersion: ORVLET_VERSION === "0.0.0-dev" ? app.getVersion() : ORVLET_VERSION,
    platform: resolveOrvletBuiltinClientPlatform(),
  });
  service.onCleanupProgress((progress) => {
    if (subscriber && !subscriber.isDestroyed()) {
      subscriber.send(PlatformChannels.StorageCleanupProgress, progress);
    }
  });
  service.onScanProgress((snapshot) => {
    if (subscriber && !subscriber.isDestroyed()) {
      subscriber.send(PlatformChannels.StorageScanProgress, snapshot);
    }
  });
  return service;
}

/** Only the Resource Manager window can launch the storage command; when the window is closed, the scanning is cancelled, avoiding background scanning. */
function bindSubscriber(event: IpcMainInvokeEvent): void {
  if (subscriber === event.sender) return;
  subscriber = event.sender;
  const win = BrowserWindow.fromWebContents(event.sender);
  win?.once("closed", () => {
    if (subscriber !== event.sender) return;
    subscriber = null;
    if (latestJobId && service) {
      void service.cancelScan(latestJobId);
      latestJobId = null;
    }
  });
}

/** Pure function: the given path must fall within a data root, preventing the renderer from opening arbitrary paths with the system file manager. */
function isPathInsideStorageRoots(absolutePath: string, roots: StorageRootSpec[]): boolean {
  const target = resolve(absolutePath);
  return roots.some((root) => {
    const back = relative(resolve(root.path), target);
    return back === "" || (!back.startsWith("..") && !isAbsolute(back));
  });
}

export function registerResourceManagerStorageIpc(): void {
  ipcMain.handle(PlatformChannels.StorageStartScan, async (event) => {
    bindSubscriber(event);
    const result = await getService().startScan();
    latestJobId = result.jobId;
    return result;
  });
  ipcMain.handle(PlatformChannels.StorageCancelScan, async (_event, jobId: string) => {
    if (!service) return;
    await service.cancelScan(jobId);
    if (latestJobId === jobId) latestJobId = null;
  });
  ipcMain.handle(PlatformChannels.StorageGetSnapshot, async () =>
    service ? service.getSnapshot() : null,
  );
  ipcMain.handle(PlatformChannels.StorageClean, async (event, request: StorageCleanRequest) => {
    bindSubscriber(event);
    return getService().clean(request);
  });
  ipcMain.handle(PlatformChannels.StoragePreviewCleanup, async (event) => {
    bindSubscriber(event);
    return getService().previewCleanup();
  });
  ipcMain.handle(
    PlatformChannels.StorageRunCleanup,
    async (event, request: StorageCleanupRunRequest) => {
      bindSubscriber(event);
      if (
        !request ||
        typeof request.previewId !== "string" ||
        !Array.isArray(request.groupIds) ||
        !request.groupIds.every((id) => typeof id === "string")
      ) {
        throw new Error("invalid storage cleanup request");
      }
      return getService().runCleanup({ previewId: request.previewId, groupIds: request.groupIds });
    },
  );
  ipcMain.handle(PlatformChannels.StorageCancelCleanup, async (_event, runId: string) => {
    if (!service || typeof runId !== "string") return;
    await service.cancelCleanup(runId);
  });
  ipcMain.handle(PlatformChannels.StorageConsumeCleanupIntent, async () => {
    const pending = pendingCleanupIntent;
    pendingCleanupIntent = false;
    return pending;
  });
  ipcMain.handle(PlatformChannels.StorageRevealPath, async (_event, absolutePath: string) => {
    const roots = await rootsResolver.resolveRoots();
    if (typeof absolutePath !== "string" || !isPathInsideStorageRoots(absolutePath, roots)) {
      logger.warn("[resource-manager] refused to reveal path outside storage roots", {
        absolutePath,
      });
      return;
    }
    shell.showItemInFolder(absolutePath);
  });
}
