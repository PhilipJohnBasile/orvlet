import { contextBridge, ipcRenderer } from "electron";
import { PlatformChannels } from "@orvlet/shared/channels";
import { formatOrvletRendererProcessName } from "@orvlet/shared/process-names";
import type { ResourceUsageSnapshot } from "@orvlet/shared/protocol";
import type {
  StorageCleanupPreview,
  StorageCleanupProgress,
  StorageCleanupRunRequest,
  StorageCleanRequest,
  StorageCleanResult,
  StorageManagementBridge,
  StorageUsageSnapshot,
} from "@orvlet/shared/storage";

process.title = formatOrvletRendererProcessName("Resource Manager");

const storage: StorageManagementBridge = {
  startScan: (): Promise<{ jobId: string }> =>
    ipcRenderer.invoke(PlatformChannels.StorageStartScan),
  cancelScan: (jobId: string): Promise<void> =>
    ipcRenderer.invoke(PlatformChannels.StorageCancelScan, jobId),
  getSnapshot: (): Promise<StorageUsageSnapshot | null> =>
    ipcRenderer.invoke(PlatformChannels.StorageGetSnapshot),
  clean: (request: StorageCleanRequest): Promise<StorageCleanResult> =>
    ipcRenderer.invoke(PlatformChannels.StorageClean, request),
  revealPath: (absolutePath: string): Promise<void> =>
    ipcRenderer.invoke(PlatformChannels.StorageRevealPath, absolutePath),
  previewCleanup: (): Promise<StorageCleanupPreview> =>
    ipcRenderer.invoke(PlatformChannels.StoragePreviewCleanup),
  runCleanup: (request: StorageCleanupRunRequest): Promise<{ runId: string }> =>
    ipcRenderer.invoke(PlatformChannels.StorageRunCleanup, request),
  cancelCleanup: (runId: string): Promise<void> =>
    ipcRenderer.invoke(PlatformChannels.StorageCancelCleanup, runId),
  consumeCleanupIntent: (): Promise<boolean> =>
    ipcRenderer.invoke(PlatformChannels.StorageConsumeCleanupIntent),
  subscribeCleanupProgress: (listener) => {
    const handler = (_event: unknown, progress: StorageCleanupProgress) => listener(progress);
    ipcRenderer.on(PlatformChannels.StorageCleanupProgress, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.StorageCleanupProgress, handler);
  },
  subscribeScanProgress: (listener) => {
    const handler = (_event: unknown, snapshot: StorageUsageSnapshot) => listener(snapshot);
    ipcRenderer.on(PlatformChannels.StorageScanProgress, handler);
    return () => ipcRenderer.removeListener(PlatformChannels.StorageScanProgress, handler);
  },
};

/**
 * Resource Manager window preload — fast resource retrieval + storage management commands.
 * No need to remove MessagePort because the Resource Manager window does not use RPC services and has no access to the desktop's persistent main link;
 * Storage services are provided by main; here is only the ipc bridge.
 */
contextBridge.exposeInMainWorld("resourceManager", {
  setSamplingActive: (active: boolean): void =>
    ipcRenderer.send(PlatformChannels.SetResourceUsageSamplingActive, active),
  getSnapshot: (): Promise<ResourceUsageSnapshot> =>
    ipcRenderer.invoke(PlatformChannels.GetResourceUsageSnapshot),
  storage,
});
