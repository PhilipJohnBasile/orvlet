export const SNAPSHOT_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const SNAPSHOT_MAX_UNTRACKED_FILES = 5_000;
export const SNAPSHOT_MAX_UNTRACKED_BYTES = 200 * 1024 * 1024;
/** At most this many uncaptured paths are recorded; beyond that, restoring to the snapshot is refused. */
export const SNAPSHOT_MAX_UNCAPTURED_LISTED = 5_000;
export const UNCAPTURED_TRAILER = "Orvlet-Uncaptured-v1: ";

/** Paths that existed but were not held by a snapshot; null when the record is missing or incomplete. */

export interface WorkspaceSnapshot {
  /** The Git commit object that holds the project folder's files. */
  commit: string;
  /** The work tree's top folder. */
  root: string;
  /**
   * The project folder relative to `root` ("" when it is the top). Only paths under it are
   * snapshotted, compared and restored; the rest of the repository is never touched.
   */
  scope: string;
  /** Untracked files left out (too large, or over the count or size budget). */
  skippedFiles: string[];
  /** Untracked, not ignored files left out because their names say they hold credentials. */
  skippedCredentialFiles: string[];
}

export type WorkspaceSnapshotChange = { path: string; status: "added" | "modified" | "deleted" };

/** Thrown when a repository's configuration names programs Git would run; no snapshot is taken. */
export class WorkspaceSnapshotRefusedError extends Error {}

export interface RestoreWorkspaceResult {
  /** The snapshot of the files before the restore (the undo point). */
  undo: WorkspaceSnapshot;
  changes: WorkspaceSnapshotChange[];
  /**
   * Files the target did not hold but that may have existed then (ignored or skipped when it was
   * taken): they are left untouched instead of deleted.
   */
  kept: string[];
}

export interface WorkspaceRestorePlan extends RestoreWorkspaceResult {
  target: string;
  /** The project folder's real path. */
  project: string;
  /** Paths the undo snapshot holds. */
  captured: ReadonlySet<string>;
  /** Paths the undo snapshot or the target holds. */
  known: ReadonlySet<string>;
}

export class WorkspaceRestoreRefusedError extends Error {}
