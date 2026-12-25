// Files opened with Orvlet from Finder, the Dock or another app (specs/dock-file-drop.md): this main
// window takes the paths Main queued, starts a new task in the active project (or No project) and
// attaches them to the new draft. Nothing is sent; the user writes the prompt and sends it.
import { useEffect, useRef } from "react";
import type { IPlatformService } from "@orvlet/shared";
import type { CreateTaskRequest } from "@/app-shell/types.js";
import { toast } from "@/components/ui/toast.js";
import { isTaskWindow } from "@/lib/desktopWindowRole.js";
import {
  OPENED_FILES_NOT_ATTACHED_MESSAGE,
  attachOpenedFilesWhenReady,
} from "@/lib/openedFilesAttach.js";
import { logger } from "@/logger.js";

export {
  OPENED_FILES_ATTACH_INTERVAL_MS,
  OPENED_FILES_ATTACH_TIMEOUT_MS,
  OPENED_FILES_NOT_ATTACHED_MESSAGE,
  attachOpenedFilesWhenReady,
} from "@/lib/openedFilesAttach.js";

export function useOpenedFilesIntake(input: {
  platform: IPlatformService;
  enabled: boolean;
  startNewTask: (source: string, request: CreateTaskRequest) => void;
  /** The active project key after the new task started (`workspaceIdentity?.trim() || workspacePath`). */
  activeWorkspaceKey: () => string | null;
}): void {
  const { platform, enabled } = input;
  const active = enabled && !isTaskWindow();
  const latestRef = useRef(input);
  latestRef.current = input;
  useEffect(() => {
    if (!active || !platform.takeOpenedFiles) return;
    let disposed = false;
    const take = () => {
      void platform
        .takeOpenedFiles?.()
        .then(async (paths) => {
          if (disposed || paths.length === 0) return;
          const { startNewTask, activeWorkspaceKey } = latestRef.current;
          startNewTask("open-files", {});
          const attached = await attachOpenedFilesWhenReady({ paths, workspaceKey: activeWorkspaceKey });
          if (!attached && !disposed) {
            toast(OPENED_FILES_NOT_ATTACHED_MESSAGE, { variant: "warning", dedupeKey: "opened-files" });
          }
        })
        .catch((error: unknown) => logger.warn("[open-files] taking opened files failed", error));
    };
    take();
    const dispose = platform.onOpenedFilesAvailable?.(take);
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [active, platform]);
}
