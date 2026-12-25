/**
 * Storage module public contract: the service interfaces and types used by the Resource Manager "Save" tab are re-exported.
 * Only import from here; the details (Worker, fs, catalog rules) are all internal to the module.
 */
import type { Event } from "@orvlet/rpc";
import type {
  StorageCleanupApi,
  StorageCleanupProgress,
  StorageManagementApi,
  StorageUsageSnapshot,
} from "@orvlet/shared";

// The single source of truth for data types is @orvlet/shared (easy to share between the renderer bridge and main, and easy to reference in service exports).
export type {
  StorageCategoryId,
  StorageCategoryUsage,
  StorageCleanupApi,
  StorageCleanupGroupId,
  StorageCleanupPreview,
  StorageCleanupProgress,
  StorageCleanupRunRequest,
  StorageCleanRequest,
  StorageCleanResult,
  StorageCleanability,
  StorageEntryUsage,
  StorageManagementApi,
  StoragePathError,
  StorageRootId,
  StorageRootSpec,
  StorageRootUsage,
  StorageScanStatus,
  StorageUsageSnapshot,
  StorageVolume,
  StorageVolumeGroup,
} from "@orvlet/shared";

/**
 * Storage service instance interface. Currently held by desktop main (dedicated to the resource manager window),
 * no longer registered as a host RPC service; therefore no ServiceDescriptor / channel.
 */
export interface IStorageService extends StorageManagementApi, StorageCleanupApi {
  onScanProgress: Event<StorageUsageSnapshot>;
  /** Cleanup run progress (specs/storage-cleanup.md); the final status is delivered too. */
  onCleanupProgress: Event<StorageCleanupProgress>;
  /** Cancels the scan and releases the event source. */
  dispose(): void;
}
