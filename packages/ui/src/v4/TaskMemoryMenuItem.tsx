// Task menu → Use memory for this task (specs/instruction-controls.md). Shown only while the pane
// that shows the task reports project memory as available to it.
import { BrainIcon } from "lucide-react";
import { DropdownMenuCheckboxItem } from "@/components/ui/dropdown-menu.js";
import { toast } from "@/components/ui/toast.js";
import {
  requestSetTaskMemory,
  taskMemoryKey,
  useTaskMemoryStateStore,
  type TaskMemoryTarget,
} from "@/v4/taskMemoryRequests.js";

export function TaskMemoryMenuItem(target: TaskMemoryTarget) {
  const state = useTaskMemoryStateStore((store) => store.byTaskKey[taskMemoryKey(target)]);
  if (!state) return null;
  return (
    <DropdownMenuCheckboxItem
      checked={state.enabled}
      data-testid="task-menu-task-memory"
      onCheckedChange={(checked) => {
        if (!requestSetTaskMemory({ ...target, enabled: checked === true })) {
          toast("Open the task to change its memory setting.");
        }
      }}
    >
      <BrainIcon className="size-4" aria-hidden="true" />
      <span className="flex-1">Use memory for this task</span>
    </DropdownMenuCheckboxItem>
  );
}
