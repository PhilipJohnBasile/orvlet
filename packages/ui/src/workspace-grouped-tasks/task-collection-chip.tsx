import { memo } from "react";
import { cn } from "@/components/lib/utils.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { selectTaskCollection, useTaskCollectionStore } from "@/store/taskCollectionStore.js";
import { getTaskGroupDisplayTitle } from "@/workspace-grouped-tasks/group-title.js";
import { TASK_GROUP_COLOR_CLASS } from "@/workspace-grouped-tasks/types.js";

/** Small colored chip naming the task's collection; rendered in every sidebar view. */
export const TaskCollectionChip = memo(function TaskCollectionChip({
  task,
}: {
  task: { taskId: string; workspacePath: string; workspaceIdentity?: string };
}) {
  const { intl } = useOrvletIntl();
  const taskEntityKey = buildTaskEntityKey(task);
  const collection = useTaskCollectionStore((state) => selectTaskCollection(state, taskEntityKey));
  if (!collection) {
    return null;
  }
  const title = getTaskGroupDisplayTitle(collection, {
    cron: intl.formatMessage({ id: "taskGroup.cronGroupName" }),
    offPeak: intl.formatMessage({ id: "offPeak.sidebar.groupTitle" }),
  });
  const label = intl.formatMessage({ id: "taskGroup.chipLabel" }, { title });
  return (
    <span
      data-testid="task-collection-chip"
      data-collection-id={collection.id}
      aria-label={label}
      title={label}
      className={cn(
        "max-w-20 shrink truncate rounded-full px-1.5 text-ui-xs leading-4",
        TASK_GROUP_COLOR_CLASS[collection.color],
      )}
    >
      {title}
    </span>
  );
});
