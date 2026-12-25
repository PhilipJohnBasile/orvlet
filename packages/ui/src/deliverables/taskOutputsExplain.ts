import { toast } from "@/components/ui/toast.js";
import { requestTaskOutputs, type TaskOutputsScope } from "./taskOutputsRequests.js";

/** Asks the pane showing the task to open Deliverables or the gallery; explains when none does. */
export function requestTaskOutputsOrExplain(taskId: string, scope: TaskOutputsScope): void {
  if (!requestTaskOutputs({ taskId, scope })) {
    toast("Open the task first to see its deliverables.");
  }
}
