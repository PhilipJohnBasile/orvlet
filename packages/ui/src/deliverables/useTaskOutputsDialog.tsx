import { useEffect, useState, type ReactNode } from "react";
import { addTaskWorkbenchActionListener } from "@/task-context/taskWorkbenchActions.js";
import { TaskOutputsDialog, type TaskOutputsDialogProps } from "./TaskOutputsDialog.js";
import { addTaskOutputsListener, type TaskOutputsScope } from "./taskOutputsRequests.js";

/** Mounts the dialog for one session pane and answers `requestTaskOutputs` for its task. */
export function useTaskOutputsDialog(
  props: Omit<
    TaskOutputsDialogProps,
    "open" | "scope" | "onScopeChange" | "onOpenChange" | "taskId"
  > & {
    taskId: string | null;
    remoteSessionId?: string | null;
  },
): ReactNode {
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<TaskOutputsScope>("task");
  const { taskId } = props;
  useEffect(() => {
    if (!taskId) return;
    return addTaskWorkbenchActionListener(
      {
        sessionId: taskId,
        workspacePath: props.workspacePath,
        workspaceIdentity: props.workspaceIdentity,
        remoteSessionId: props.remoteSessionId,
      },
      (action) => {
        if (action !== "outputs") return false;
        setScope("task");
        setOpen(true);
        return true;
      },
    );
  }, [taskId, props.workspacePath, props.workspaceIdentity, props.remoteSessionId]);
  useEffect(() => {
    if (!taskId) return;
    return addTaskOutputsListener(taskId, (nextScope) => {
      setScope(nextScope);
      setOpen(true);
    });
  }, [taskId]);
  if (!taskId) return null;
  return (
    <TaskOutputsDialog
      {...props}
      taskId={taskId}
      open={open}
      scope={scope}
      onScopeChange={setScope}
      onOpenChange={setOpen}
    />
  );
}
