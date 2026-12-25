// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Single & batch confirmed delete helpers for Archive view (specs/composer-and-thread-ergonomics.md).

import { memo, useState } from "react";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useDeleteMode } from "@/hooks/useDeleteMode.js";
import { deleteTaskRecoverably, type DeleteMode } from "@/lib/recoverableTaskDelete.js";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";
import type { IOrvletAgentService, IOrvletTaskService } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";

export interface SelectedArchivedTaskTarget {
  taskKey: string;
  taskId: string;
  title: string;
  workspacePath: string;
  workspaceIdentity?: string;
  taskService: IOrvletTaskService;
  agentService: IOrvletAgentService;
}

export async function deleteSingleArchivedTaskWithConfirmation(options: {
  target: SelectedArchivedTaskTarget;
  deleteMode: DeleteMode;
  confirmDialog: (input: {
    title: string;
    description: string;
    confirmLabel: string;
  }) => Promise<boolean>;
  titlePrefix: string;
  description: string;
  confirmLabel: string;
  platform: IPlatformService | null | undefined;
  onStart: () => void;
  onFinish: () => void;
  onDeleted: (target: { workspacePath: string; workspaceIdentity?: string; taskId: string }) => void;
}): Promise<boolean> {
  const confirmed = await options.confirmDialog({
    title: `${options.titlePrefix}: "${options.target.title}"`,
    description: options.description,
    confirmLabel: options.confirmLabel,
  });
  if (!confirmed) return false;

  options.onStart();
  try {
    const scope = {
      taskId: options.target.taskId,
      workspacePath: options.target.workspacePath,
      ...(options.target.workspaceIdentity
        ? { workspaceIdentity: options.target.workspaceIdentity }
        : {}),
    };
    const result = await deleteTaskRecoverably({
      target: scope,
      title: options.target.title,
      mode: options.deleteMode,
      platform: options.platform ?? undefined,
      agentService: options.target.agentService,
      deleteTask: () => options.target.taskService.deleteTask(scope),
    });
    if (!result.ok) {
      toast(result.message, { variant: "warning" });
      return false;
    }
    options.onDeleted({
      workspacePath: options.target.workspacePath,
      workspaceIdentity: options.target.workspaceIdentity,
      taskId: options.target.taskId,
    });
    return true;
  } catch (error) {
    logger.error("[WorkspaceArchivedTasksFlatSection] Failed to delete archived task:", error);
    return false;
  } finally {
    options.onFinish();
  }
}

export const ArchivedTasksBatchDeleteBar = memo(function ArchivedTasksBatchDeleteBar({
  selectedTasks,
  onClearSelection,
  onDeleted,
  onRefresh,
}: {
  selectedTasks: readonly SelectedArchivedTaskTarget[];
  onClearSelection: () => void;
  onDeleted: (target: { workspacePath: string; workspaceIdentity?: string; taskId: string }) => void;
  onRefresh: () => void;
}) {
  const confirmDialog = useConfirmDialog();
  const platform = useOptionalPlatform();
  const deleteMode = useDeleteMode();
  const [deleting, setDeleting] = useState(false);

  if (selectedTasks.length === 0) return null;

  const handleDeleteSelected = () => {
    void (async () => {
      const count = selectedTasks.length;
      const confirmed = await confirmDialog({
        title: `Delete ${count} archived ${count === 1 ? "task" : "tasks"}?`,
        description:
          deleteMode === "trash"
            ? `Move ${count} selected archived ${count === 1 ? "task" : "tasks"} to Trash?`
            : `Permanently delete ${count} selected archived ${count === 1 ? "task" : "tasks"}? This cannot be undone.`,
        confirmLabel: `Delete ${count}`,
      });
      if (!confirmed) return;

      setDeleting(true);
      let failed = 0;
      try {
        for (const item of selectedTasks) {
          try {
            const scope = {
              taskId: item.taskId,
              workspacePath: item.workspacePath,
              ...(item.workspaceIdentity ? { workspaceIdentity: item.workspaceIdentity } : {}),
            };
            const result = await deleteTaskRecoverably({
              target: scope,
              title: item.title,
              mode: deleteMode,
              platform,
              agentService: item.agentService,
              deleteTask: () => item.taskService.deleteTask(scope),
            });
            if (result.ok) {
              onDeleted({
                workspacePath: item.workspacePath,
                workspaceIdentity: item.workspaceIdentity,
                taskId: item.taskId,
              });
            } else {
              failed += 1;
            }
          } catch (error) {
            failed += 1;
            logger.error("[ArchivedTasksBatchDeleteBar] Failed to delete archived task:", error);
          }
        }
        onClearSelection();
        onRefresh();
        if (failed > 0) {
          toast(`Failed to delete ${failed} archived ${failed === 1 ? "task" : "tasks"}.`, {
            variant: "warning",
          });
        }
      } finally {
        setDeleting(false);
      }
    })();
  };

  return (
    <div
      data-testid="archive-batch-delete-bar"
      className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-subtle px-2.5 py-1.5 text-ui-xs"
    >
      <span className="font-medium text-foreground">
        {selectedTasks.length} selected
      </span>
      <div className="flex items-center gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={deleting}
          onClick={onClearSelection}
          data-testid="archive-batch-clear"
          className="h-6 px-2 text-ui-xs"
        >
          Clear
        </Button>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          disabled={deleting}
          onClick={handleDeleteSelected}
          data-testid="archive-batch-delete"
          className="h-6 gap-1 px-2 text-ui-xs"
        >
          <Trash2 className="size-3" aria-hidden="true" />
          <span>{deleting ? "Deleting…" : `Delete (${selectedTasks.length})`}</span>
        </Button>
      </div>
    </div>
  );
});
