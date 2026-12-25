/**
 * Pure presentation rules for the storage cleanup preview (specs/storage-cleanup.md).
 */
import type {
  StorageCleanupGroupId,
  StorageCleanupPreview,
  StorageCleanupProgress,
} from "@orvlet/shared";

export function storageCleanupGroupTitleId(id: StorageCleanupGroupId): string {
  return `resourceManager.storage.cleanup.group.${id}`;
}

export function storageCleanupGroupDescriptionId(id: StorageCleanupGroupId): string {
  return `resourceManager.storage.cleanup.groupDescription.${id}`;
}

/** Groups with something to delete start checked unless the group says otherwise (orphaned worktrees). */
export function defaultStorageCleanupSelection(
  preview: StorageCleanupPreview,
): Set<StorageCleanupGroupId> {
  return new Set(
    preview.groups
      .filter((group) => group.bytes > 0 || group.fileCount > 0)
      .filter((group) => group.selectedByDefault)
      .map((group) => group.id),
  );
}

export function selectedStorageCleanupBytes(
  preview: StorageCleanupPreview,
  selection: ReadonlySet<StorageCleanupGroupId>,
): number {
  return preview.groups
    .filter((group) => selection.has(group.id))
    .reduce((sum, group) => sum + group.bytes, 0);
}

/** The groups a run may receive: selected and not empty, in preview order. */
export function storageCleanupRunGroups(
  preview: StorageCleanupPreview,
  selection: ReadonlySet<StorageCleanupGroupId>,
): StorageCleanupGroupId[] {
  return preview.groups
    .filter((group) => selection.has(group.id) && (group.bytes > 0 || group.fileCount > 0))
    .map((group) => group.id);
}

export function storageCleanupPercent(progress: StorageCleanupProgress): number {
  if (progress.totalCount <= 0) return progress.status === "running" ? 0 : 100;
  return Math.min(100, Math.round((progress.processedCount / progress.totalCount) * 100));
}

export type StorageCleanupOutcome = "nothing" | "freed" | "partial" | "cancelled" | "failed";

export function storageCleanupOutcome(progress: StorageCleanupProgress): StorageCleanupOutcome {
  if (progress.status === "failed") return "failed";
  if (progress.status === "cancelled") return "cancelled";
  if (progress.failures.length > 0) return "partial";
  return progress.deletedCount === 0 ? "nothing" : "freed";
}
