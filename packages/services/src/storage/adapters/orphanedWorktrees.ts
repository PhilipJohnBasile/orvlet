/**
 * Orphaned worktree adapter for storage cleanup: sizes the directories the Git worktree service reports
 * as orphaned (specs/worktrees.md) and removes one only through that service's own checks.
 */
import type { OrphanedWorktreeDirectory, OrphanedWorktreePort } from "../app/ports.js";
import { walkStorageRoot } from "./fsWalker.js";

export interface OrphanedWorktreeSource {
  listOrphansAcrossRepositories(): Promise<Array<{ directory: string; repoRoot: string }>>;
  removeOrphan(request: {
    workspacePath: string;
    directory: string;
    confirm: boolean;
  }): Promise<{ removed: boolean; message: string }>;
}

export function createOrphanedWorktreeAdapter(source: OrphanedWorktreeSource): OrphanedWorktreePort {
  return {
    async listOrphanedWorktrees() {
      const orphans = await source.listOrphansAcrossRepositories();
      const sized: OrphanedWorktreeDirectory[] = [];
      for (const orphan of orphans) {
        let bytes = 0;
        let fileCount = 0;
        await walkStorageRoot({
          rootPath: orphan.directory,
          onEntry: (entry) => {
            bytes += entry.bytes;
            fileCount += 1;
          },
        }).catch(() => undefined);
        sized.push({ ...orphan, bytes, fileCount });
      }
      return sized;
    },
    // The user selected this exact directory in the preview; the service re-checks containment and registration.
    removeOrphanedWorktree: (entry) =>
      source.removeOrphan({ workspacePath: entry.repoRoot, directory: entry.directory, confirm: true }),
  };
}
