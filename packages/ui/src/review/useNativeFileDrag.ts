// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Self-contained hook wiring file pills to native OS Finder drag through IPlatformService.startFileDrag
// (specs/forge-files-worktree-dx.md). Refuses remote workspaces, traversal paths, and non-local URIs.
import { useCallback, useMemo, type DragEvent as ReactDragEvent } from "react";
import type { IPlatformService } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { isAbsoluteFilePath, joinFilePath } from "@/lib/path.js";

const REMOTE_OR_URI_PREFIX = /^(?:remote:|ssh:|https?:|file:|sftp:|ftp:)/iu;

export interface NativeFileDragTarget {
  filePath?: string | null;
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  remoteSessionId?: string | null;
}

/**
 * Resolves a validated absolute local filesystem path eligible for native OS Finder drag,
 * or null if the target belongs to a remote workspace or contains traversal/control characters.
 */
export function resolveNativeLocalDragPath(target: NativeFileDragTarget): string | null {
  const { filePath, workspacePath, workspaceIdentity, remoteSessionId } = target;
  if (remoteSessionId?.trim()) return null;
  const trimmedIdentity = workspaceIdentity?.trim();
  const trimmedWorkspace = workspacePath?.trim() ?? "";
  if (trimmedIdentity) {
    if (REMOTE_OR_URI_PREFIX.test(trimmedIdentity)) return null;
    if (trimmedWorkspace && trimmedIdentity !== trimmedWorkspace) return null;
  }

  if (typeof filePath !== "string" || /[\u0000-\u001f\u007f]/u.test(filePath)) return null;
  const rawPath = filePath.trim();
  if (!rawPath) return null;
  if (REMOTE_OR_URI_PREFIX.test(rawPath)) return null;
  if (rawPath.split(/[\\/]/u).includes("..")) return null;

  if (isAbsoluteFilePath(rawPath)) {
    return rawPath;
  }
  if (!trimmedWorkspace || !isAbsoluteFilePath(trimmedWorkspace)) return null;
  if (/[\u0000-\u001f\u007f]/u.test(trimmedWorkspace) || trimmedWorkspace.split(/[\\/]/u).includes("..")) {
    return null;
  }
  return joinFilePath(trimmedWorkspace, rawPath);
}

export interface UseNativeFileDragOptions extends NativeFileDragTarget {
  platform?: Pick<IPlatformService, "startFileDrag"> | null;
  disabled?: boolean;
  onRefused?: (reason: string) => void;
}

export interface UseNativeFileDragResult {
  canDrag: boolean;
  localPath: string | null;
  dragProps: {
    draggable: boolean;
    onDragStart: (event: ReactDragEvent<HTMLElement>) => void;
  };
}

export function useNativeFileDrag(options: UseNativeFileDragOptions): UseNativeFileDragResult {
  const contextPlatform = useOptionalPlatform();
  const activePlatform = options.platform !== undefined ? options.platform : contextPlatform;
  const localPath = useMemo(
    () =>
      options.disabled
        ? null
        : resolveNativeLocalDragPath({
            filePath: options.filePath,
            workspacePath: options.workspacePath,
            workspaceIdentity: options.workspaceIdentity,
            remoteSessionId: options.remoteSessionId,
          }),
    [options.disabled, options.filePath, options.workspacePath, options.workspaceIdentity, options.remoteSessionId],
  );
  const startFileDrag = activePlatform?.startFileDrag;
  const canDrag = Boolean(localPath && startFileDrag);

  const onDragStart = useCallback(
    (event: ReactDragEvent<HTMLElement>) => {
      if (!localPath || !startFileDrag) {
        options.onRefused?.("Native Finder drag is available for local files only.");
        return;
      }
      event.preventDefault();
      startFileDrag(localPath);
    },
    [localPath, options.onRefused, startFileDrag],
  );

  return {
    canDrag,
    localPath,
    dragProps: {
      draggable: canDrag,
      onDragStart,
    },
  };
}
