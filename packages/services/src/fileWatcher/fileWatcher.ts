import type { Event } from "@orvlet/rpc";
import type { FileWatchEvent } from "@orvlet/shared";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * File system watching service
 *
 * Managed as one watcher instance per route. The UI calls the unreported watch() when opening a directory;
 * the Git workspace status can call watch() in reverse. Events are delivered via onDynamicChange over the RPC event stream.
 */
export interface IFileWatcherService {
  /** Start watching. Returns watcherId, used by unwatch and the event subscription. */
  watch(params: { path: string; recursive?: boolean }): Promise<{ id: string }>;
  /** Stop watching and release the watcher and related resources. */
  unwatch(params: { id: string }): Promise<void>;
  /** Stop all watching. Used when the host exits for cleanup, to uniformly close the underlying fs.watch handles. */
  disposeAll(): void;
  /** Subscribe to change events by watcherId (onDynamic* pattern, automatically routed over RPC). */
  onDynamicChange(id: string): Event<FileWatchEvent>;
}

export const IFileWatcherService = createServiceDescriptor<IFileWatcherService>(
  ServiceChannels.FileWatcher,
);
