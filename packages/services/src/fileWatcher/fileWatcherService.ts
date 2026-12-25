import { watch, type FSWatcher } from "node:fs";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { Emitter, Event, type Event as RpcEvent } from "@orvlet/rpc";
import type { FileWatchEvent } from "@orvlet/shared";
import { createServiceLogger, type ServiceLogger } from "#src/logger/serviceLogger.js";
import type { IFileWatcherService } from "./fileWatcher.js";
import { registerMemoryDiagnosticsProvider } from "#src/memoryDiagnostics.js";

/** Debounce interval (ms) to coalesce bursts such as `git checkout`. */
const DEBOUNCE_MS = 150;
/** Maximum wait (ms) so continuous writes faster than DEBOUNCE_MS never starve subscribers. */
const MAX_WAIT_MS = 1_000;

interface PendingChange {
  changedPaths: Set<string>;
  hasUnknownChangedPath: boolean;
  sawRename: boolean;
}

interface WatchedTargetIdentity {
  dev: number;
  ino: number;
  isDirectory: boolean;
}

interface WatcherInstance {
  path: string;
  watcher: FSWatcher;
  changeEmitter: Emitter<FileWatchEvent>;
  /** Trailing debounce timer. */
  debounceTimer: ReturnType<typeof setTimeout> | null;
  /** Propagates `changedPath` only when the batch contains one unambiguous path. */
  pendingChangedPaths: Set<string>;
  hasUnknownChangedPath: boolean;
  /** Non-resetting max-wait timer ensuring periodic flushes under continuous writes. */
  maxWaitTimer: ReturnType<typeof setTimeout> | null;
  /** True when the current batch saw a `rename` event; triggers one identity check on flush. */
  sawRename: boolean;
  flushing: boolean;
  flushRequested: boolean;
  /** Symlink-followed `stat` identity captured on watch start, matching `fs.watch` binding. */
  targetIdentity: WatchedTargetIdentity | null;
}

/** Error codes that mean the operating system has no watch handles left; retrying cannot help. */
export function isWatchLimitError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOSPC" || code === "EMFILE" || code === "ENFILE";
}

/**
 * Paths inside a Git directory that Git rewrites while it only reads the repository (the lock file a
 * `git status` takes, object and pack housekeeping, the fsmonitor socket). A change to one of them is
 * the host's own read, so it must not trigger another read.
 */
export function isHostGitReadNoise(path: string): boolean {
  const parts = path.split(/[\\/]/u);
  const gitIndex = parts.lastIndexOf(".git");
  if (gitIndex < 0) return false;
  const inside = parts.slice(gitIndex + 1);
  const first = inside[0] ?? "";
  if (first === "objects" || first === "fsmonitor--daemon" || first === "gc.log" || first === "gc.pid") return true;
  return inside.length === 1 && first.endsWith(".lock");
}

export function resolveFileWatchChangedPath(
  watchedDirectoryPath: string,
  fileName: string | Buffer | null,
): string | undefined {
  if (fileName === null) {
    return undefined;
  }
  const normalizedFileName = fileName.toString().trim();
  return normalizedFileName ? resolve(watchedDirectoryPath, normalizedFileName) : undefined;
}

export function createFileWatcherService(options?: {
  logger?: ServiceLogger;
  /** Replaces `fs.watch`; tests use it to simulate watch-limit errors or synthetic events. */
  watchImpl?: typeof watch;
  /** Alias for `watchImpl`. */
  watchFactory?: typeof watch;
  /** Replaces `fs.promises.stat`; tests use it to simulate displaced-inode identity checks. */
  statPath?: typeof stat;
  debounceMs?: number;
  maxWaitMs?: number;
}): IFileWatcherService {
  const watchFs = options?.watchImpl ?? options?.watchFactory ?? watch;
  const statPath = options?.statPath ?? stat;
  const debounceMs = options?.debounceMs ?? DEBOUNCE_MS;
  const maxWaitMs = options?.maxWaitMs ?? MAX_WAIT_MS;
  const hasCustomWatchWithoutStat =
    (options?.watchImpl !== undefined || options?.watchFactory !== undefined) &&
    options?.statPath === undefined;
  const log = options?.logger ?? createServiceLogger("file-watcher");
  const watchers = new Map<string, WatcherInstance>();
  let nextId = 0;
  // Memory diagnostics counter: tracks open watchers so leaked subscriptions are visible.
  const memoryDiagnostics = registerMemoryDiagnosticsProvider("fileWatcher", () => ({
    open: watchers.size,
  }));

  function cleanup(id: string): void {
    const w = watchers.get(id);
    if (!w) return;
    if (w.debounceTimer) clearTimeout(w.debounceTimer);
    if (w.maxWaitTimer) clearTimeout(w.maxWaitTimer);
    w.watcher.close();
    w.changeEmitter.dispose();
    watchers.delete(id);
  }

  function emitChange(instance: WatcherInstance, change: PendingChange): void {
    const onlyChangedPath =
      !change.hasUnknownChangedPath && change.changedPaths.size === 1
        ? change.changedPaths.values().next().value
        : undefined;
    instance.changeEmitter.fire({
      dirPath: instance.path,
      ...(onlyChangedPath ? { changedPath: onlyChangedPath } : {}),
    });
  }

  function takePendingChange(instance: WatcherInstance): PendingChange {
    const change: PendingChange = {
      changedPaths: instance.pendingChangedPaths,
      hasUnknownChangedPath: instance.hasUnknownChangedPath,
      sawRename: instance.sawRename,
    };
    instance.pendingChangedPaths = new Set();
    instance.hasUnknownChangedPath = false;
    instance.sawRename = false;
    return change;
  }

  function clearFlushTimers(instance: WatcherInstance): void {
    if (instance.debounceTimer) {
      clearTimeout(instance.debounceTimer);
      instance.debounceTimer = null;
    }
    if (instance.maxWaitTimer) {
      clearTimeout(instance.maxWaitTimer);
      instance.maxWaitTimer = null;
    }
  }

  function scheduleChange(id: string, instance: WatcherInstance): void {
    if (instance.debounceTimer) {
      clearTimeout(instance.debounceTimer);
    }
    instance.debounceTimer = setTimeout(() => void flushChange(id, instance), debounceMs);
    if (!instance.maxWaitTimer) {
      // Independent max-wait timer does not reset on subsequent events, preventing starvation
      // when writes arrive faster than the trailing debounce interval.
      instance.maxWaitTimer = setTimeout(() => void flushChange(id, instance), maxWaitMs);
    }
  }

  async function flushChange(id: string, instance: WatcherInstance): Promise<void> {
    clearFlushTimers(instance);
    if (watchers.get(id) !== instance) return;
    if (instance.flushing) {
      instance.flushRequested = true;
      return;
    }

    instance.flushing = true;
    const change = takePendingChange(instance);
    if (change.sawRename && instance.targetIdentity !== null) {
      // Verify directory identity once per rename batch; events arriving during `stat` queue
      // into the next batch instead of being dropped or merged into this check.
      let identityValid: boolean;
      try {
        const current = await statPath(instance.path);
        identityValid =
          current.dev === instance.targetIdentity.dev &&
          current.ino === instance.targetIdentity.ino &&
          current.isDirectory() === instance.targetIdentity.isDirectory;
      } catch {
        identityValid = false;
      }
      if (watchers.get(id) !== instance) return;
      if (!identityValid) {
        // `fs.watch` stays bound to a displaced inode; emit one final refresh and close so
        // events from the moved/deleted directory are never reported under the original path.
        log.warn(undefined, "Watched directory identity changed; emitting final event and closing watcher", {
          path: instance.path,
        });
        emitChange(instance, {
          changedPaths: new Set(),
          hasUnknownChangedPath: true,
          sawRename: false,
        });
        cleanup(id);
        return;
      }
    }

    if (watchers.get(id) !== instance) return;
    emitChange(instance, change);
    instance.flushing = false;
    if (instance.flushRequested) {
      instance.flushRequested = false;
      void flushChange(id, instance);
    }
  }

  return {
    async watch(params: { path: string; recursive?: boolean }): Promise<{ id: string }> {
      const id = String(nextId++);
      const changeEmitter = new Emitter<FileWatchEvent>();
      const recursive = params.recursive ?? false;

      let fsWatcher: FSWatcher;
      try {
        let targetIdentity: WatchedTargetIdentity | null = null;
        try {
          const targetStat = await statPath(params.path);
          targetIdentity = {
            dev: targetStat.dev,
            ino: targetStat.ino,
            isDirectory: targetStat.isDirectory(),
          };
        } catch (error) {
          if (!hasCustomWatchWithoutStat) throw error;
        }

        // Default watches one directory non-recursively; workspace-wide Git watchers opt into recursive.
        fsWatcher = watchFs(params.path, { recursive }, (eventType, fileName) => {
          const instance = watchers.get(id);
          if (!instance) return;

          const changedPath = resolveFileWatchChangedPath(instance.path, fileName);
          if (changedPath && isHostGitReadNoise(changedPath)) return;
          if (changedPath) {
            instance.pendingChangedPaths.add(changedPath);
          } else {
            instance.hasUnknownChangedPath = true;
          }

          if (eventType === "rename") {
            // Defer identity verification until flush so bursts do not emit extra empty events.
            instance.sawRename = true;
          }
          scheduleChange(id, instance);
        });

        watchers.set(id, {
          path: params.path,
          watcher: fsWatcher,
          changeEmitter,
          debounceTimer: null,
          pendingChangedPaths: new Set(),
          hasUnknownChangedPath: false,
          maxWaitTimer: null,
          sawRename: false,
          flushing: false,
          flushRequested: false,
          targetIdentity,
        });
      } catch (error) {
        changeEmitter.dispose();
        const message = error instanceof Error ? error.message : String(error);
        if (isWatchLimitError(error)) {
          throw new Error(
            `Unable to monitor the directory '${params.path}': the operating system's file watch limit is exhausted. Changes will not refresh automatically; close other watchers or raise the limit, then reopen the project.`,
          );
        }
        throw new Error(`Unable to monitor the directory '${params.path}': ${message}`);
      }

      // Emit a final event and clean up if the OS watcher errors (e.g. watch-limit exhaustion).
      fsWatcher.on("error", (error) => {
        const instance = watchers.get(id);
        if (instance) {
          log.warn(undefined, "File watcher error; cleaning up watcher", {
            id,
            path: instance.path,
            error: error instanceof Error ? error.message : String(error),
          });
          // Report watch-limit exhaustion once as degraded without retrying.
          instance.changeEmitter.fire({
            dirPath: instance.path,
            ...(isWatchLimitError(error) ? { degraded: "watch-limit" as const } : {}),
          });
          cleanup(id);
        }
      });

      return { id };
    },

    async unwatch(params: { id: string }): Promise<void> {
      cleanup(params.id);
    },

    disposeAll(): void {
      memoryDiagnostics.dispose();
      const ids = Array.from(watchers.keys());
      for (const id of ids) {
        cleanup(id);
      }
    },

    onDynamicChange(id: string): RpcEvent<FileWatchEvent> {
      const watcher = watchers.get(id);
      if (!watcher) {
        // A watcher can be cleaned up between watch() returning and onDynamicChange subscribing;
        // stale IDs are recoverable and must not throw into the RPC subscription path.
        log.warn(undefined, "Ignoring change subscription for inactive file watcher", { id });
        return Event.None;
      }
      return watcher.changeEmitter.event;
    },
  };
}
