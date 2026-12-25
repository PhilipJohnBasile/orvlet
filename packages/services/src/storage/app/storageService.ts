/**
 * IStorageService implementation: owns scanning jobs and the current cleanup task.
 * Performs no IO; root directory, history, removal, and system locations are all injected via ports.
 */
import { Emitter } from "@orvlet/rpc";
import type { IStorageService } from "../contract.js";
import { planStorageClean } from "../domain/cleanPlan.js";
import { getStorageCategoryCleanability, getStorageCleanScopes } from "../domain/storageCatalog.js";
import type {
  StorageCleanupProgress,
  StorageRootId,
  StorageRootSpec,
  StorageUsageSnapshot,
} from "@orvlet/shared";
import type {
  FsCleanerPort,
  OrphanedWorktreePort,
  ReleasedBrowserProfilePort,
  RootsResolverPort,
  ScanRunnerPort,
} from "./ports.js";
import { createStorageCleanupController } from "./storageCleanup.js";
import { createScanJob, type ScanJob } from "./scanJob.js";

interface StorageServiceDependencies {
  roots: RootsResolverPort;
  scanRunner: ScanRunnerPort;
  cleaner: FsCleanerPort;
  /** Orphaned worktree listing/removal for cleanup; omitted where worktrees are not managed. */
  worktrees?: OrphanedWorktreePort;
  /** Released per-task browser profiles for cleanup; omitted where there is no embedded browser. */
  browserProfiles?: ReleasedBrowserProfilePort;
  /** This build's version and platform key, used to recognise stale built-in catalog copies. */
  appVersion?: string;
  platform?: string;
  now?: () => number;
  /** Minimum progress interval, default 300ms. */
  progressThrottleMs?: number;
}

const DEFAULT_STORAGE_PROGRESS_THROTTLE_MS = 300;

export function createStorageService(deps: StorageServiceDependencies): IStorageService {
  const now = deps.now ?? Date.now;
  const throttleMs = deps.progressThrottleMs ?? DEFAULT_STORAGE_PROGRESS_THROTTLE_MS;
  const progressEmitter = new Emitter<StorageUsageSnapshot>();
  let currentJob: ScanJob | null = null;
  let latestSnapshot: StorageUsageSnapshot | null = null;
  let latestJobId: string | null = null;
  let jobCounter = 0;
  const cleanupEmitter = new Emitter<StorageCleanupProgress>();

  function cancelCurrentJob(): void {
    currentJob?.cancel();
    currentJob = null;
  }

  const cleanup = createStorageCleanupController({
    roots: deps.roots,
    cleaner: deps.cleaner,
    worktrees: deps.worktrees,
    browserProfiles: deps.browserProfiles,
    now,
    appVersion: deps.appVersion ?? null,
    platform: deps.platform ?? null,
    emit: (progress) => cleanupEmitter.fire(progress),
    beforeRun: cancelCurrentJob,
  });

  async function resolveRoot(rootId: StorageRootId): Promise<StorageRootSpec> {
    const root = (await deps.roots.resolveRoots()).find((candidate) => candidate.id === rootId);
    if (!root) throw new Error(`storage root not available: ${rootId}`);
    return root;
  }

  return {
    async startScan() {
      cancelCurrentJob();
      const jobId = `scan-${++jobCounter}`;
      latestJobId = jobId;
      const roots = await deps.roots.resolveRoots();
      const job = createScanJob({
        jobId,
        roots,
        runner: deps.scanRunner,
        now,
        throttleMs,
        emit: (snapshot) => {
          // Only update latestSnapshot if this job is the most recently initiated job,
          // ensuring cancelled or older scan jobs do not overwrite results from newer jobs.
          if (jobId === latestJobId) {
            latestSnapshot = snapshot;
          }
          progressEmitter.fire(snapshot);
        },
      });
      currentJob = job;
      void job.done.then(() => {
        if (currentJob?.jobId === jobId) currentJob = null;
      });
      return { jobId };
    },

    async cancelScan(jobId) {
      if (currentJob?.jobId !== jobId) return;
      cancelCurrentJob();
    },

    async getSnapshot() {
      return latestSnapshot;
    },

    onScanProgress: progressEmitter.event,

    async clean(request) {
      if (getStorageCategoryCleanability(request.categoryId) === "none") {
        throw new Error(`storage category is not cleanable: ${request.categoryId}`);
      }
      // Cleaning will change the content of the disk, the scanning results will be incorrect; first cancel, UI Re-scanning after cleaning.
      cancelCurrentJob();
      const root = await resolveRoot(request.rootId);
      const scopes = getStorageCleanScopes(request.categoryId);
      const candidates = await deps.cleaner.listCandidates(root.path, scopes);
      const plan = planStorageClean({
        categoryId: request.categoryId,
        candidates,
        context: { rootId: root.id, hasCustomDataBaseDir: root.hasCustomDataBaseDir },
        now: now(),
      });
      const result = await deps.cleaner.deleteFiles(root.path, plan.targets, {
        keepDirectories: scopes.map((scope) => scope.prefix),
      });
      return { ...result, skippedCount: plan.skippedCount };
    },

    previewCleanup: cleanup.previewCleanup,
    runCleanup: cleanup.runCleanup,
    cancelCleanup: cleanup.cancelCleanup,
    onCleanupProgress: cleanupEmitter.event,

    dispose() {
      cancelCurrentJob();
      cleanup.dispose();
      progressEmitter.dispose();
      cleanupEmitter.dispose();
    },
  };
}
