// Drag nesting in a project's task list (specs/nested-sessions-hierarchy.md, "Moving and ordering"): a drop
// into / before / after a row becomes `setTaskTree` updates through the task's own workspace services;
// a drop among top-level rows keeps the list's Manual order (taskManualOrder).
import { useCallback } from "react";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { moveTaskRelative, useManualTaskOrderStore } from "@/sidebar-tasks/taskManualOrder.js";
import { setTaskTargetTree } from "@/sidebar-tasks/taskMutations.js";
import { planTaskTreeMove, type TaskTreeDropPlacement } from "@/sidebar-tasks/taskNesting.js";

export function useTaskTreeMove(params: {
  tasks: readonly OrvletTaskMeta[];
  manualScopeKey: string | null;
  arrangedTaskIds: readonly string[] | undefined;
  remoteSessionId?: string;
  enabled: boolean;
}): ((taskId: string, targetTaskId: string, placement: TaskTreeDropPlacement) => void) | undefined {
  const baseServices = useBaseWorkspaceServices();
  const { tasks, manualScopeKey, arrangedTaskIds, remoteSessionId, enabled } = params;
  const move = useCallback(
    (taskId: string, targetTaskId: string, placement: TaskTreeDropPlacement) => {
      const moved = tasks.find((task) => task.taskId === taskId);
      if (!moved) return;
      const plan = planTaskTreeMove(tasks, taskId, targetTaskId, placement);
      if (manualScopeKey && placement !== "into" && (!plan || plan.topLevel)) {
        const ids = arrangedTaskIds ?? tasks.map((task) => task.taskId);
        useManualTaskOrderStore.getState().setScopeOrder(manualScopeKey, moveTaskRelative(ids, taskId, targetTaskId, placement));
      }
      if (!plan) return;
      const previous = new Map(tasks.map((task) => [task.taskId, task]));
      setTaskTargetTree({ task: moved, ...(remoteSessionId ? { remoteSessionId } : {}) }, plan.updates, baseServices, previous).catch(
        (error: unknown) => {
          logger.warn("[SidebarTasks] Nesting failed", { taskId, error });
          toast(error instanceof Error ? error.message : "Could not nest the task.");
        },
      );
    },
    [arrangedTaskIds, baseServices, manualScopeKey, remoteSessionId, tasks],
  );
  return enabled ? move : undefined;
}
