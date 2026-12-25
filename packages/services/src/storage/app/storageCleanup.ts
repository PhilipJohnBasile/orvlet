/**
 * Storage cleanup with preview (specs/storage-cleanup.md). The preview is a dry run whose exact item list
 * is kept here; a run may delete only items of that preview, one at a time, re-checked by the adapter.
 * One run at a time; a newer preview replaces older ones, so a stale dialog cannot run an old plan.
 */
import { join } from "node:path";
import {
  STORAGE_CLEANUP_GROUP_IDS,
  type StorageCleanupEntry,
  type StorageCleanupGroupId,
  type StorageCleanupGroupPreview,
  type StorageCleanupPreview,
  type StorageCleanupProgress,
  type StorageCleanupRunRequest,
  type StoragePathError,
  type StorageRootSpec,
} from "@orvlet/shared";
import type { StorageCleanCandidate } from "../domain/cleanPlan.js";
import {
  planStorageCleanupFiles,
  STORAGE_CLEANUP_FILE_SCOPES,
  summarizeStorageCleanupFiles,
} from "../domain/cleanupPlan.js";
import type {
  FsCleanerPort,
  OrphanedWorktreeDirectory,
  OrphanedWorktreePort,
  ReleasedBrowserProfileDirectory,
  ReleasedBrowserProfilePort,
  RootsResolverPort,
} from "./ports.js";

const MAX_PREVIEW_ENTRIES = 50;

type DirectoryGroupId = "orphanedWorktrees" | "releasedBrowserProfiles";
type FileGroupId = Exclude<StorageCleanupGroupId, DirectoryGroupId>;
const FILE_GROUP_IDS = STORAGE_CLEANUP_GROUP_IDS.filter(
  (id): id is FileGroupId => id !== "orphanedWorktrees" && id !== "releasedBrowserProfiles",
);

interface PlannedFiles {
  root: StorageRootSpec;
  groupId: FileGroupId;
  files: StorageCleanCandidate[];
}

interface StoredPreview {
  previewId: string;
  files: PlannedFiles[];
  worktrees: OrphanedWorktreeDirectory[];
  browserProfiles: ReleasedBrowserProfileDirectory[];
}

export interface StorageCleanupDependencies {
  roots: RootsResolverPort;
  cleaner: FsCleanerPort;
  worktrees?: OrphanedWorktreePort;
  browserProfiles?: ReleasedBrowserProfilePort;
  now: () => number;
  appVersion?: string | null;
  platform?: string | null;
  emit: (progress: StorageCleanupProgress) => void;
  /** Called before a run starts deleting, so a concurrent scan does not report half-deleted totals. */
  beforeRun?: () => void;
}

export interface StorageCleanupController {
  previewCleanup(): Promise<StorageCleanupPreview>;
  runCleanup(request: StorageCleanupRunRequest): Promise<{ runId: string }>;
  cancelCleanup(runId: string): Promise<void>;
  dispose(): void;
}

function capEntries(entries: StorageCleanupEntry[]): { entries: StorageCleanupEntry[]; moreEntryCount: number } {
  const sorted = [...entries].sort((a, b) => b.bytes - a.bytes);
  return {
    entries: sorted.slice(0, MAX_PREVIEW_ENTRIES),
    moreEntryCount: Math.max(0, sorted.length - MAX_PREVIEW_ENTRIES),
  };
}

export function createStorageCleanupController(deps: StorageCleanupDependencies): StorageCleanupController {
  let counter = 0;
  let latestPreview: StoredPreview | null = null;
  let activeRun: { runId: string; abort: AbortController } | null = null;

  async function planFiles(root: StorageRootSpec, groupId: FileGroupId, errors: StoragePathError[]) {
    try {
      const candidates = await deps.cleaner.listCandidates(root.path, STORAGE_CLEANUP_FILE_SCOPES[groupId]);
      return planStorageCleanupFiles({
        groupId,
        candidates,
        context: { rootId: root.id, hasCustomDataBaseDir: root.hasCustomDataBaseDir },
        now: deps.now(),
        appVersion: deps.appVersion ?? null,
        platform: deps.platform ?? null,
      });
    } catch (error) {
      errors.push({ path: root.path, code: error instanceof Error ? error.name : "UNKNOWN" });
      return [];
    }
  }

  async function previewCleanup(): Promise<StorageCleanupPreview> {
    const previewId = `cleanup-preview-${++counter}`;
    const errors: StoragePathError[] = [];
    const roots = await deps.roots.resolveRoots();
    const files: PlannedFiles[] = [];
    for (const root of roots) {
      for (const groupId of FILE_GROUP_IDS) {
        const planned = await planFiles(root, groupId, errors);
        if (planned.length > 0) files.push({ root, groupId, files: planned });
      }
    }
    let worktrees: OrphanedWorktreeDirectory[] = [];
    if (deps.worktrees) {
      try {
        worktrees = await deps.worktrees.listOrphanedWorktrees();
      } catch {
        errors.push({ path: "worktrees", code: "WORKTREE_LIST_FAILED" });
      }
    }
    let browserProfiles: ReleasedBrowserProfileDirectory[] = [];
    if (deps.browserProfiles) {
      try {
        browserProfiles = await deps.browserProfiles.listReleasedBrowserProfiles();
      } catch {
        errors.push({ path: "browser-profiles", code: "BROWSER_PROFILE_LIST_FAILED" });
      }
    }
    const groups: StorageCleanupGroupPreview[] = STORAGE_CLEANUP_GROUP_IDS.map((groupId) => {
      if (groupId === "orphanedWorktrees" || groupId === "releasedBrowserProfiles") {
        const directories = groupId === "orphanedWorktrees" ? worktrees : browserProfiles;
        const entries = directories.map((item) => ({
          absolutePath: item.directory,
          bytes: item.bytes,
          fileCount: item.fileCount,
        }));
        return {
          id: groupId,
          bytes: entries.reduce((sum, item) => sum + item.bytes, 0),
          fileCount: entries.reduce((sum, item) => sum + item.fileCount, 0),
          ...capEntries(entries),
          // Orphaned worktrees may hold work; released browser profiles belong to archived tasks.
          selectedByDefault: groupId === "releasedBrowserProfiles",
        };
      }
      const planned = files.filter((item) => item.groupId === groupId);
      const entries = planned.flatMap((item) =>
        summarizeStorageCleanupFiles(groupId, item.files).map((summary) => ({
          absolutePath: join(item.root.path, summary.key),
          bytes: summary.bytes,
          fileCount: summary.fileCount,
        })),
      );
      return {
        id: groupId,
        bytes: entries.reduce((sum, item) => sum + item.bytes, 0),
        fileCount: entries.reduce((sum, item) => sum + item.fileCount, 0),
        ...capEntries(entries),
        selectedByDefault: true,
      };
    });
    latestPreview = { previewId, files, worktrees, browserProfiles };
    return {
      previewId,
      createdAt: deps.now(),
      groups,
      totalBytes: groups.reduce((sum, group) => sum + group.bytes, 0),
      errors,
    };
  }

  async function execute(runId: string, preview: StoredPreview, groupIds: Set<StorageCleanupGroupId>, signal: AbortSignal) {
    const fileBatches = preview.files.filter((item) => groupIds.has(item.groupId));
    const worktrees = groupIds.has("orphanedWorktrees") ? preview.worktrees : [];
    const browserProfiles = groupIds.has("releasedBrowserProfiles") ? preview.browserProfiles : [];
    const progress: StorageCleanupProgress = {
      runId,
      previewId: preview.previewId,
      status: "running",
      processedCount: 0,
      totalCount:
        fileBatches.reduce((sum, item) => sum + item.files.length, 0) +
        worktrees.length +
        browserProfiles.length,
      freedBytes: 0,
      deletedCount: 0,
      skippedCount: 0,
      failures: [],
    };
    let lastEmit = 0;
    const emit = (force = false) => {
      const now = deps.now();
      if (!force && now - lastEmit < 100) return;
      lastEmit = now;
      deps.emit({ ...progress, failures: [...progress.failures] });
    };
    emit(true);
    try {
      for (const batch of fileBatches) {
        if (signal.aborted || !deps.cleaner.deleteFilesIfUnchanged) break;
        await deps.cleaner.deleteFilesIfUnchanged(batch.root.path, batch.files, {
          keepDirectories: STORAGE_CLEANUP_FILE_SCOPES[batch.groupId].map((scope) => scope.prefix),
          signal,
          onItem: (outcome, target, error) => {
            progress.processedCount += 1;
            if (outcome === "deleted") {
              progress.deletedCount += 1;
              progress.freedBytes += target.bytes;
            } else if (outcome === "skipped") {
              progress.skippedCount += 1;
            } else if (error) {
              progress.failures.push(error);
            }
            emit();
          },
        });
      }
      for (const worktree of worktrees) {
        if (signal.aborted || !deps.worktrees) break;
        try {
          const result = await deps.worktrees.removeOrphanedWorktree(worktree);
          if (result.removed) {
            progress.deletedCount += worktree.fileCount;
            progress.freedBytes += worktree.bytes;
          } else {
            progress.skippedCount += 1;
          }
        } catch {
          progress.failures.push({ path: worktree.directory, code: "WORKTREE_REMOVE_FAILED" });
        }
        progress.processedCount += 1;
        emit();
      }
      for (const profile of browserProfiles) {
        if (signal.aborted || !deps.browserProfiles) break;
        try {
          const result = await deps.browserProfiles.removeReleasedBrowserProfile(profile.directory);
          if (result.removed) {
            progress.deletedCount += profile.fileCount;
            progress.freedBytes += profile.bytes;
          } else {
            progress.skippedCount += 1;
          }
        } catch {
          progress.failures.push({ path: profile.directory, code: "BROWSER_PROFILE_REMOVE_FAILED" });
        }
        progress.processedCount += 1;
        emit();
      }
      progress.status = signal.aborted ? "cancelled" : "complete";
    } catch {
      progress.status = "failed";
    }
    emit(true);
  }

  return {
    previewCleanup,

    async runCleanup(request) {
      const preview = latestPreview;
      if (!preview || preview.previewId !== request.previewId) {
        throw new Error("storage cleanup preview is out of date; review it again");
      }
      if (activeRun) throw new Error("storage cleanup is already running");
      const groupIds = new Set(
        request.groupIds.filter((id): id is StorageCleanupGroupId =>
          (STORAGE_CLEANUP_GROUP_IDS as readonly string[]).includes(id),
        ),
      );
      // A preview is used at most once; running again requires a fresh dry run.
      latestPreview = null;
      const runId = `cleanup-run-${++counter}`;
      const abort = new AbortController();
      activeRun = { runId, abort };
      deps.beforeRun?.();
      void execute(runId, preview, groupIds, abort.signal).finally(() => {
        if (activeRun?.runId === runId) activeRun = null;
      });
      return { runId };
    },

    async cancelCleanup(runId) {
      if (activeRun?.runId === runId) activeRun.abort.abort();
    },

    dispose() {
      activeRun?.abort.abort();
      activeRun = null;
      latestPreview = null;
    },
  };
}
