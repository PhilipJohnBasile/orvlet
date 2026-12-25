// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// React hook wiring OS folder drag-and-drop onto WorkspaceSidebar to add/open projects
// (specs/composer-and-thread-ergonomics.md).

import { useCallback, useRef, useState, type DragEvent } from "react";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import {
  isExternalFolderDropDragEvent,
  resolveDroppedProjectFolders,
} from "./sidebarFolderDrop.js";

export function useSidebarFolderDrop(
  onOpenProjectFolderPath: ((path: string) => Promise<void> | void) | undefined,
) {
  const platform = useOptionalPlatform();
  const baseServices = useBaseWorkspaceServices();
  const [isFolderDragOver, setIsFolderDragOver] = useState(false);
  const dragDepthRef = useRef(0);

  const onDragEnter = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (!onOpenProjectFolderPath || !isExternalFolderDropDragEvent(event.dataTransfer)) return;
      event.preventDefault();
      dragDepthRef.current += 1;
      setIsFolderDragOver(true);
    },
    [onOpenProjectFolderPath],
  );

  const onDragOver = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (!onOpenProjectFolderPath || !isExternalFolderDropDragEvent(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      if (!isFolderDragOver) setIsFolderDragOver(true);
    },
    [isFolderDragOver, onOpenProjectFolderPath],
  );

  const onDragLeave = useCallback((event: DragEvent<HTMLElement>) => {
    if (!isExternalFolderDropDragEvent(event.dataTransfer)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsFolderDragOver(false);
    }
  }, []);

  const onDrop = useCallback(
    (event: DragEvent<HTMLElement>) => {
      if (!onOpenProjectFolderPath || !isExternalFolderDropDragEvent(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      dragDepthRef.current = 0;
      setIsFolderDragOver(false);

      const dataTransfer = event.dataTransfer;
      const getPathForFile = platform?.getPathForFile?.bind(platform);
      void (async () => {
        const result = await resolveDroppedProjectFolders({
          dataTransfer,
          getPathForFile,
          statPath: async (path) => {
            const stat = await baseServices.fileService.stat({ path });
            return { isDirectory: stat.type === "directory" };
          },
        });
        for (const folder of result.folders) {
          try {
            await onOpenProjectFolderPath(folder);
          } catch (error) {
            logger.warn("[WorkspaceSidebar] Failed to open dropped folder", { error });
            toast("Could not open the dropped folder.", { variant: "warning" });
          }
        }
        if (result.folders.length === 0 && result.firstRejectedReason) {
          toast(result.firstRejectedReason, { variant: "warning" });
        } else if (result.rejectedCount > 0) {
          toast("Skipped non-folder items; only folders can be added as projects.", {
            variant: "warning",
          });
        }
      })();
    },
    [baseServices.fileService, onOpenProjectFolderPath, platform],
  );

  return {
    isFolderDragOver,
    folderDropHandlers: {
      onDragEnter,
      onDragOver,
      onDragLeave,
      onDrop,
    },
  };
}
