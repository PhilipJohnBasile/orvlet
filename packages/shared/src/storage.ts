/**
 * Shared types for Storage Management (Resource Manager Storage tab).
 * Data is produced by StorageService in the main process and exposed
 * via preload to the Resource Manager renderer; both services and UI reference these definitions.
 */
/** Two data roots: ~/.orvlet in the user directory, and .orvlet in dataBaseDir. */
export type StorageRootId = "home" | "dataBaseDir";

export const STORAGE_CATEGORY_IDS = [
  "sessionStore",
  "subagentTranscripts",
  "toolOutputs",
  "modelTrajectory",
  "devTraces",
  "logs",
  "backups",
  "exports",
  "runtimes",
  "config",
  "other",
] as const;

export type StorageCategoryId = (typeof STORAGE_CATEGORY_IDS)[number];

/** The entry's positioning path goes beyond the upper limit of the overlapping item; the UI shows it as `the remaining N items`. */
export const STORAGE_MORE_ENTRIES_PATH = "…";

/** none: no cleaning offered; safe: clean directly; confirm: requires double confirmation. */
export type StorageCleanability = "none" | "safe" | "confirm";

/** Scan input: the root directory analyzed by RootsResolverPort. */
export interface StorageRootSpec {
  id: StorageRootId;
  path: string;
  /** Whether the custom data storage route is enabled; once enabled, home under root v2 is treated as an old copy and assigned to "Other". */
  hasCustomDataBaseDir: boolean;
}

export interface StorageVolume {
  /** Stable key for the same physical volume (stat().dev); roots with the same key are grouped into the same disk card. */
  deviceId: string;
  /** mac/Linux carry the path; Windows uses the roots. */
  mountPoint: string;
  totalBytes: number;
  freeBytes: number;
}

export interface StorageEntryUsage {
  /** The directory of relative roots. */
  relativePath: string;
  bytes: number;
  fileCount: number;
}

export interface StorageCategoryUsage {
  id: StorageCategoryId;
  bytes: number;
  fileCount: number;
  cleanability: StorageCleanability;
  /** The next level of the destination path, subject to a byte-count limit. */
  entries: StorageEntryUsage[];
}

export interface StorageRootUsage {
  id: StorageRootId;
  path: string;
  /** If statfs fails, null: show only usage, not disk capacity. */
  volume: StorageVolume | null;
  bytes: number;
  fileCount: number;
  categories: StorageCategoryUsage[];
}

export type StorageScanStatus = "scanning" | "complete" | "cancelled" | "failed";

export interface StoragePathError {
  path: string;
  code: string;
}

export interface StorageUsageSnapshot {
  jobId: string;
  status: StorageScanStatus;
  startedAt: number;
  finishedAt?: number;
  roots: StorageRootUsage[];
  /** EACCES / ENOENT are local errors and do not interrupt scanning. */
  errors: StoragePathError[];
}

export interface StorageCleanRequest {
  rootId: StorageRootId;
  categoryId: StorageCategoryId;
}

export interface StorageCleanResult {
  freedBytes: number;
  deletedCount: number;
  /** Number of files matched by the protected rules (e.g. today's logs, 24h meeting directories). */
  skippedCount: number;
  failures: StoragePathError[];
}

/** Disk view: roots on the same physical volume are grouped together for the disk card. */
export interface StorageVolumeGroup {
  /** volume.deviceId: identifies failed roots, keyed by root path. */
  key: string;
  volume: StorageVolume | null;
  roots: StorageRootUsage[];
  bytes: number;
}

/**
 * The root directory is classified according to the physical volume: with deviceId The roots in the same group; detection of the failure roots in their own group.
 * Purified function, the group’s root order consistent with input, the group bytes to order.
 */
export function groupStorageRootsByVolume(roots: StorageRootUsage[]): StorageVolumeGroup[] {
  const groups = new Map<string, StorageVolumeGroup>();
  for (const root of roots) {
    const key = root.volume ? `dev:${root.volume.deviceId}` : `path:${root.path}`;
    const group = groups.get(key);
    if (group) {
      group.roots.push(root);
      group.bytes += root.bytes;
      continue;
    }
    groups.set(key, { key, volume: root.volume, roots: [root], bytes: root.bytes });
  }
  return [...groups.values()].sort((a, b) => b.bytes - a.bytes);
}

/** The main process side storage service and renderer Command of the bridge. */
export interface StorageManagementApi {
  /** Start a scan; if it is already done job It will be cancelled first. */
  startScan(): Promise<{ jobId: string }>;
  /** Cancel the appointment job; Not current job for no-op. */
  cancelScan(jobId: string): Promise<void>;
  /** The last instant photo (during or completed), never scaned old for null. */
  getSnapshot(): Promise<StorageUsageSnapshot | null>;
  /** Cleaning according to categories; the calling party is responsible for second confirmation. the calling in the scanning will first cancel the current scanning. */
  clean(request: StorageCleanRequest): Promise<StorageCleanResult>;
}

/**
 * Storage cleanup with preview (specs/storage-cleanup.md). A preview is a dry run: it lists exactly what a
 * later run may delete. A run deletes only items of that preview, re-checked one by one; user data
 * (tasks, sessions, settings, credentials, memories, projects) is never a candidate.
 */
export const STORAGE_CLEANUP_GROUP_IDS = [
  "caches",
  "oldLogs",
  "tempExports",
  "staleRuntimeCopies",
  "orphanedWorktrees",
  "releasedBrowserProfiles",
] as const;

export type StorageCleanupGroupId = (typeof STORAGE_CLEANUP_GROUP_IDS)[number];

/** One entry shown in the preview: a file, or a directory summarized with its size and file count. */
export interface StorageCleanupEntry {
  absolutePath: string;
  bytes: number;
  fileCount: number;
}

export interface StorageCleanupGroupPreview {
  id: StorageCleanupGroupId;
  bytes: number;
  fileCount: number;
  /** Largest entries first, capped; `moreEntryCount` counts the rest. */
  entries: StorageCleanupEntry[];
  moreEntryCount: number;
  /** Groups that may hold work the user cares about (orphaned worktrees) start unchecked. */
  selectedByDefault: boolean;
}

export interface StorageCleanupPreview {
  previewId: string;
  createdAt: number;
  groups: StorageCleanupGroupPreview[];
  totalBytes: number;
  errors: StoragePathError[];
}

export interface StorageCleanupRunRequest {
  previewId: string;
  groupIds: StorageCleanupGroupId[];
}

export type StorageCleanupRunStatus = "running" | "complete" | "cancelled" | "failed";

export interface StorageCleanupProgress {
  runId: string;
  previewId: string;
  status: StorageCleanupRunStatus;
  processedCount: number;
  totalCount: number;
  freedBytes: number;
  deletedCount: number;
  /** Items that changed since the preview (newer, grown, replaced) and were left alone. */
  skippedCount: number;
  failures: StoragePathError[];
}

/** Optional cleanup API; absent on hosts that only offer per-category cleaning. */
export interface StorageCleanupApi {
  previewCleanup(): Promise<StorageCleanupPreview>;
  runCleanup(request: StorageCleanupRunRequest): Promise<{ runId: string }>;
  cancelCleanup(runId: string): Promise<void>;
}

/** preload Exposure to the Resource Manager renderer The Bridge:`window.resourceManager.storage`. */
export interface StorageManagementBridge extends StorageManagementApi, Partial<StorageCleanupApi> {
  /** Cleanup progress; the final status is delivered through it too. */
  subscribeCleanupProgress?(listener: (progress: StorageCleanupProgress) => void): () => void;
  /** Whether the window was opened to review a cleanup (Settings → Data & storage). */
  consumeCleanupIntent?(): Promise<boolean>;
  /** The progress events:≥300ms and a single time, payload The full quick image; the final is also sent through it. return the cancelled subscription function. */
  subscribeScanProgress(listener: (snapshot: StorageUsageSnapshot) => void): () => void;
  /** Locate the route in the system file manager (it must be located within a data root, main The side test). */
  revealPath(absolutePath: string): Promise<void>;
}
