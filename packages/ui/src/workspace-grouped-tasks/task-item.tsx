import { memo } from "react";
import { useDroppable } from "@dnd-kit/core";
import type { UniqueIdentifier } from "@dnd-kit/core";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { MessageCirclePlus } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { GroupedTaskRow } from "@/workspace-grouped-tasks/task-row.js";
import type { TaskGroupMenuItem } from "@/workspace-grouped-tasks/shared.js";

export function EmptyGroupDropZone({
  groupId,
  onCreateTask,
}: {
  groupId: string;
  onCreateTask: () => void;
}) {
  const { intl } = useOrvletIntl();
  const droppable = useDroppable({
    id: `group-empty-drop:${groupId}`,
    data: {
      type: "grouped-empty-drop-zone",
      groupId,
    },
  });
  return (
    <button
      ref={droppable.setNodeRef}
      type="button"
      data-grouped-empty-drop-zone-id={groupId}
      className={cn(
        "flex h-7 w-full items-center gap-1.5 rounded-lg px-2.5 text-left text-ui-base text-foreground-subtle transition-[background-color,color] duration-150 ease-out motion-reduce:transition-none",
        "hover:bg-surface-hover hover:text-foreground",
        droppable.isOver && "bg-surface-hover text-foreground",
        "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-input-border-focused",
      )}
      onClick={(event) => {
        event.stopPropagation();
        onCreateTask();
      }}
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onTouchStart={(event) => event.stopPropagation()}
    >
      <MessageCirclePlus aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="min-w-0">{intl.formatMessage({ id: "taskGroup.emptyDropZoneAction" })}</span>
    </button>
  );
}

function GroupedTaskItemComponent({
  task,
  groupId,
  groups,
  remoteSessionId,
  activeWorkspacePath,
  activeWorkspaceIdentity,
  activeTaskId,
  workspaceLabel,
  onSelectTask,
  onCloseTask,
  onOpenFileTree,
  onMoveTaskToGroup,
  onMoveTaskToTop,
  onStartRenameTask,
  onArchiveTask,
  onMarkTaskAsUnread,
  dragId,
  dragging,
  dragOverlay,
  tooltipsDisabled,
}: {
  task: OrvletTaskMeta;
  groupId?: string;
  groups: TaskGroupMenuItem[];
  remoteSessionId?: string;
  activeWorkspacePath: string;
  activeWorkspaceIdentity?: string;
  activeTaskId: string | null;
  workspaceLabel: string;
  onSelectTask: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
  onCloseTask: (task: OrvletTaskMeta) => void;
  onOpenFileTree?: (task: OrvletTaskMeta) => void;
  onMoveTaskToGroup: (task: OrvletTaskMeta, groupId: string | null) => void;
  onMoveTaskToTop: (task: OrvletTaskMeta) => void;
  onStartRenameTask: (task: OrvletTaskMeta) => void;
  onArchiveTask: (task: OrvletTaskMeta) => void;
  onMarkTaskAsUnread: (task: OrvletTaskMeta) => void;
  dragId?: UniqueIdentifier;
  dragging?: boolean;
  dragOverlay?: boolean;
  tooltipsDisabled?: boolean;
}) {
  return (
    <div className={cn("rounded-lg border border-transparent py-px")}>
      <GroupedTaskRow
        task={task}
        currentGroupId={groupId}
        groups={groups}
        remoteSessionId={remoteSessionId}
        activeWorkspacePath={activeWorkspacePath}
        activeWorkspaceIdentity={activeWorkspaceIdentity}
        activeTaskId={activeTaskId}
        workspaceLabel={workspaceLabel}
        onSelectTask={onSelectTask}
        onCloseTask={onCloseTask}
        onOpenFileTree={onOpenFileTree}
        onMoveTaskToGroup={onMoveTaskToGroup}
        onMoveTaskToTop={onMoveTaskToTop}
        onStartRenameTask={onStartRenameTask}
        onArchiveTask={onArchiveTask}
        onMarkTaskAsUnread={onMarkTaskAsUnread}
        dragId={dragId}
        dragging={dragging}
        dragOverlay={dragOverlay}
        tooltipsDisabled={tooltipsDisabled}
      />
    </div>
  );
}

export const GroupedTaskItem = memo(GroupedTaskItemComponent);
