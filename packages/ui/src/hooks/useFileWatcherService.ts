/**
 * useFileWatcherService — file system monitoring hook
 *
 * Adds fs.watch subscription on top of useReaddir.
 * Automatically refreshes when the directory changes; no manual update needed.
 */
import { useState, useEffect, useCallback } from "react";
import type { FileEntry } from "@orvlet/shared";
import type { IDisposable } from "@orvlet/rpc";
import { useServices } from "./useServices.js";
import { logger } from "@/logger.js";

/**
 * File system monitoring hook for reading directories
 *
 * Same interface as useReaddir, but automatically watches the directory when mounted,
 * and automatically refreshes on changes. Automatically unwatches when unmounted.
 */
export function useWatchedReaddir(path: string) {
  const { fileService, fileWatcherService } = useServices();
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await fileService.readdir({ path });
      setEntries(result);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setLoading(false);
    }
  }, [fileService, path]);

  // The initial reading
  useEffect(() => {
    refresh();
  }, [refresh]);

  // File system monitoring: watch when mounted, unwatch when unmounted
  useEffect(() => {
    let cancelled = false;
    let watcherId: string | null = null;
    const disposables: IDisposable[] = [];

    // Use a ref to store the refresh callback and avoid stale event callback closures
    const refreshRef = { current: refresh };

    fileWatcherService
      .watch({ path })
      .then(({ id }) => {
        if (cancelled) {
          // The component has been unmounted; release the watcher immediately
          fileWatcherService.unwatch({ id });
          return;
        }
        watcherId = id;

        // Subscribe to change events and automatically update the directory list when one is received
        const sub = fileWatcherService.onDynamicChange(id)(() => {
          logger.info(`[FileWatcher] Change the directory and update automatically path=${path}`);
          refreshRef.current();
        });
        disposables.push(sub);
      })
      .catch((err) => {
        // watch Failure does not affect the basic function ( readdir Only recorded logs
        if (!cancelled) {
          logger.warn(`[FileWatcher] Monitoring directory fails path=${path}:`, err);
        }
      });

    return () => {
      cancelled = true;
      for (const d of disposables) d.dispose();
      if (watcherId) fileWatcherService.unwatch({ id: watcherId });
    };
  }, [fileWatcherService, path, refresh]);

  return { entries, loading, error, refresh };
}
