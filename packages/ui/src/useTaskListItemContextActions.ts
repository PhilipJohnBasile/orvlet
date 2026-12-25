import type { OrvletProvider } from "@orvlet/shared";
import { useCallback } from "react";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useTaskNativeSessionLogFile } from "@/hooks/useTaskNativeSessionLogFile.js";
import { useTaskSessionFilePath } from "@/hooks/useTaskSessionFilePath.js";
import { useWorkspaceOpenInEditorTarget } from "@/hooks/useWorkspaceOpenInEditorTarget.js";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";

interface TaskPathState {
  loading: boolean;
  path: string | null;
  exists: boolean;
}

interface TaskListItemContextActionsResult {
  taskSessionFile: TaskPathState;
  taskNativeSessionLogFile: TaskPathState;
  fileManagerLabel: string;
  handleCopyText: (label: string, value: string | null) => Promise<void>;
  handleOpenTaskPathInFileManager: () => Promise<void>;
}

export function useTaskListItemContextActions({
  workspacePath,
  remoteSessionId,
  workspaceIdentity,
  taskId,
  provider,
  intl,
  loadTaskPaths = true,
}: {
  workspacePath: string;
  remoteSessionId?: string;
  workspaceIdentity?: string;
  taskId: string;
  provider?: OrvletProvider;
  intl: {
    formatMessage: (desc: { id: string }, values?: Record<string, string>) => string;
  };
  loadTaskPaths?: boolean;
}): TaskListItemContextActionsResult {
  const platform = usePlatform();
  const workspaceOpenTarget = useWorkspaceOpenInEditorTarget({
    workspacePath,
    workspaceIdentity,
    workspaceRemoteSessionId: remoteSessionId,
  });
  const taskSessionFile = useTaskSessionFilePath(workspacePath, taskId, workspaceIdentity, {
    // task session/log The route is used only for the right-to-key menu items; do not trigger the volume in the list rearrangement when the menu is not opened RPC.
    enabled: loadTaskPaths,
  });
  const taskNativeSessionLogFile = useTaskNativeSessionLogFile(
    workspacePath,
    taskId,
    provider ?? null,
    workspaceIdentity,
    { enabled: loadTaskPaths },
  );
  const handleCopyText = useCallback(
    async (label: string, value: string | null) => {
      if (!value) {
        return;
      }

      try {
        if (!platform.writeClipboardText)
          throw new Error("Clipboard is unavailable on this platform.");
        await platform.writeClipboardText(value);
        toast("Copied to clipboard.");
      } catch (error) {
        logger.warn("[TaskListItem] Copying text failed", {
          label,
          error: error instanceof Error ? error.message : String(error),
        });
        toast("Could not copy to the clipboard. Please try again.");
      }
    },
    [platform],
  );

  const handleOpenTaskPathInFileManager = useCallback(async () => {
    const hasRemoteWorkspaceScope = Boolean(
      remoteSessionId || workspaceIdentity?.trim() || workspaceOpenTarget.isRemoteWorkspace,
    );
    if (hasRemoteWorkspaceScope) {
      // A remote project path is not a path on this Mac, so it never opens in Finder.
      logger.warn("[TaskListItem] remote workspace It does not support the file manager", {
        taskId,
        path: workspacePath,
        remoteKind: workspaceOpenTarget.remoteTarget?.kind ?? "unresolved",
      });
      return;
    }

    if (isMacLike()) {
      const result = await platform.openInEditor("finder", workspacePath);
      if (result.success) {
        return;
      }
    }

    const result = await platform.openInFileManager(workspacePath);
    if (!result.success) {
      // Header / task in the menu.” Open in Finder”The word should be to open the project directory.
      // It was previously linked task session The file route, the menu availability also follows task Take the documents,
      // once session The file has not yet been analyzed, the user will see it Finder The entrance is not available.
      // The change is always open workspacePath, The behavior and “ Copy path=The project route is consistent.
      logger.warn("[TaskListItem] opened workspace The path failed", {
        taskId,
        path: workspacePath,
        error: result.error ?? "unknown-error",
      });
      toast(result.error ?? "Could not open this folder.");
    }
  }, [
    platform,
    remoteSessionId,
    taskId,
    workspaceIdentity,
    workspaceOpenTarget.isRemoteWorkspace,
    workspaceOpenTarget.remoteTarget,
    workspacePath,
  ]);

  return {
    taskSessionFile,
    taskNativeSessionLogFile,
    fileManagerLabel: getFileManagerLabel(intl),
    handleCopyText,
    handleOpenTaskPathInFileManager,
  };
}

function isMacLike(): boolean {
  if (typeof navigator === "undefined") {
    return false;
  }

  return /mac/i.test(navigator.userAgent);
}

function getFileManagerLabel(intl: {
  formatMessage: (desc: { id: string }, values?: Record<string, string>) => string;
}) {
  if (isMacLike()) {
    return intl.formatMessage({ id: "appHeader.openInFinder" });
  }

  return intl.formatMessage({ id: "appHeader.openInFileManager" });
}
