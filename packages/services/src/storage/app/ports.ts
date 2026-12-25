/**
 * App port layer: storageService depends on these IO interfaces, which are implemented by adapters and injected by the desktop host.
 */
import type { StorageCleanCandidate } from "../domain/cleanPlan.js";
import type { StorageCleanScope } from "../domain/storageCatalog.js";
import type {
  StoragePathError,
  StorageRootSpec,
  StorageRootUsage,
  StorageVolume,
} from "@orvlet/shared";

export interface RootsResolverPort {
  resolveRoots(): Promise<StorageRootSpec[]>;
}

export interface StorageScanProgress {
  roots: StorageRootUsage[];
  errors: StoragePathError[];
}

export interface StorageScanRunRequest {
  roots: StorageRootSpec[];
  signal: AbortSignal;
  /** Adapters report progress at their own pace; flow control is the app layer's job and responsibility. */
  onProgress: (progress: StorageScanProgress) => void;
}

export interface ScanRunnerPort {
  /** When cancelled, reject with AbortError (name === "AbortError"). */
  run(request: StorageScanRunRequest): Promise<StorageScanProgress>;
}

export interface VolumeProbePort {
  probe(path: string): Promise<StorageVolume | null>;
}

export interface StorageDeleteResult {
  deletedCount: number;
  freedBytes: number;
  failures: StoragePathError[];
}

export interface StorageGuardedDeleteOptions {
  keepDirectories: string[];
  signal: AbortSignal;
  /** Called after every processed file with its outcome. */
  onItem: (outcome: "deleted" | "skipped" | "failed", target: StorageCleanCandidate, error?: StoragePathError) => void;
}

export interface FsCleanerPort {
  listCandidates(rootPath: string, scopes: StorageCleanScope[]): Promise<StorageCleanCandidate[]>;
  /**
   * Deletes previewed files one at a time, re-checking each against the preview first (same size, not
   * modified since). Stops before the next file once the signal is aborted.
   */
  deleteFilesIfUnchanged?(
    rootPath: string,
    targets: StorageCleanCandidate[],
    options: StorageGuardedDeleteOptions,
  ): Promise<void>;
  deleteFiles(
    rootPath: string,
    targets: StorageCleanCandidate[],
    options: { keepDirectories: string[] },
  ): Promise<StorageDeleteResult>;
}

export interface OrphanedWorktreeDirectory {
  /** Absolute path of the directory inside the managed worktree folder. */
  directory: string;
  /** The repository whose bucket holds it; removal is checked against this repository again. */
  repoRoot: string;
  bytes: number;
  fileCount: number;
}

/**
 * Orphaned worktree directories (specs/worktrees.md): directories in a managed bucket that Git no longer
 * lists. Listing is read-only; removal re-checks registration and containment for that exact path.
 */
export interface OrphanedWorktreePort {
  listOrphanedWorktrees(): Promise<OrphanedWorktreeDirectory[]>;
  removeOrphanedWorktree(entry: { directory: string; repoRoot: string }): Promise<{ removed: boolean; message: string }>;
}

/** A per-task browser profile folder whose task was archived or deleted (specs/browser-use.md). */
export interface ReleasedBrowserProfileDirectory {
  directory: string;
  bytes: number;
  fileCount: number;
}

/**
 * Released browser profiles: listing is read-only; removal re-checks that the folder is still a
 * released, unloaded task profile.
 */
export interface ReleasedBrowserProfilePort {
  listReleasedBrowserProfiles(): Promise<ReleasedBrowserProfileDirectory[]>;
  removeReleasedBrowserProfile(directory: string): Promise<{ removed: boolean; message: string }>;
}
