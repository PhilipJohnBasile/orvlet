import { useEffect } from "react";
import type { IFileWatcherService } from "@orvlet/services";
import { logger } from "@/logger.js";

const WATCH_DEBOUNCE_MS = 300;

/** workspacePath may be Windows Route; along its own separator puzzle directory, don’t put `/` Mixed in `\\` The path. */
function savedWorkflowsDirectoryPath(workspacePath: string): string {
  const separator = workspacePath.includes("\\") && !workspacePath.includes("/") ? "\\" : "/";
  const trimmed = workspacePath.replace(/[\\/]+$/u, "");
  return `${trimmed}${separator}.orvlet${separator}workflows`;
}

/**
 * Watches the saved-workflows directory and refreshes the center automatically
 * after a save. When the directory does not exist, watch fails — that is
 * normal (most projects have no saved workflow), so skip quietly and do not
 * reject: only this layer sees it. On Linux, fs.watch submission depends on
 * the service instance, so when the instance changes (remote reconnect) the
 * effect destroys the old watcher and rebuilds it; the old host id does not
 * disappear.
 *
 * The project group passes `workspacePath` (deriving `<ws>/.orvlet/workflows`);
 * the whole group passes `directory` (the protocol list returns the complete
 * catalog, i.e. `~/.orvlet/workflows`). Choose one — `directory` takes priority.
 */
export function useSavedWorkflowsDirectoryWatch({
  fileWatcherService,
  workspacePath,
  directory,
  enabled,
  refresh,
}: {
  fileWatcherService: IFileWatcherService;
  workspacePath?: string | null | undefined;
  directory?: string | null | undefined;
  enabled: boolean;
  refresh: (options: { bypassCache?: boolean }) => Promise<void>;
}): void {
  const resolvedDirectory =
    directory ?? (workspacePath ? savedWorkflowsDirectoryPath(workspacePath) : null);
  useEffect(() => {
    if (!enabled || !resolvedDirectory) return;
    let disposed = false;
    let watchId: string | null = null;
    let subscription: { dispose: () => void } | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const directoryPath = resolvedDirectory;
    void fileWatcherService
      .watch({ path: directoryPath })
      .then(({ id }) => {
        if (disposed) {
          void fileWatcherService.unwatch({ id });
          return;
        }
        watchId = id;
        subscription = fileWatcherService.onDynamicChange(id)(() => {
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => {
            timer = null;
            void refresh({ bypassCache: true });
          }, WATCH_DEBOUNCE_MS);
        });
      })
      .catch((error: unknown) => {
        logger.debug("[SavedWorkflows] to listen .orvlet/workflows Failure (catalogue may not exist yet)", {
          path: directoryPath,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      subscription?.dispose();
      if (watchId) void fileWatcherService.unwatch({ id: watchId });
    };
  }, [enabled, fileWatcherService, refresh, resolvedDirectory]);
}
