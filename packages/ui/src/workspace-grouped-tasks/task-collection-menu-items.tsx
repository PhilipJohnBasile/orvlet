import type { OrvletTaskGroupColor } from "@orvlet/services";
import { CRON_DEFAULT_GROUP_ID } from "@orvlet/shared";
import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu.js";
import { TaskGroupColorDot } from "@/workspace-grouped-tasks/colors.js";
import { getTaskGroupDisplayTitle } from "@/workspace-grouped-tasks/group-title.js";

/**
 * "Move to collection…" and "Remove from collection" for a task context menu, shared by every sidebar view.
 * Scheduled is never a target and a scheduled task's membership is not user-editable.
 */
export function TaskCollectionMenuItems({
  intl,
  collections,
  currentCollectionId,
  disabledReason,
  onMove,
}: {
  intl: { formatMessage: (desc: { id: string }, values?: Record<string, string>) => string };
  collections: ReadonlyArray<{ id: string; title: string; color: OrvletTaskGroupColor }>;
  currentCollectionId?: string;
  disabledReason?: string;
  onMove: (collectionId: string | null) => void;
}) {
  const inScheduled = currentCollectionId === CRON_DEFAULT_GROUP_ID;
  const blockedReason =
    disabledReason ??
    (inScheduled ? intl.formatMessage({ id: "taskGroup.scheduledReadOnly" }) : undefined);
  const targets = collections.filter(
    (collection) => collection.id !== CRON_DEFAULT_GROUP_ID && collection.id !== currentCollectionId,
  );
  const titles = {
    cron: intl.formatMessage({ id: "taskGroup.cronGroupName" }),
    offPeak: intl.formatMessage({ id: "offPeak.sidebar.groupTitle" }),
  };
  return (
    <>
      <ContextMenuSub>
        <ContextMenuSubTrigger
          disabled={Boolean(blockedReason) || targets.length === 0}
          title={blockedReason}
          data-testid="task-move-to-collection"
        >
          {intl.formatMessage({ id: "taskGroup.moveToGroup" })}
        </ContextMenuSubTrigger>
        <ContextMenuSubContent className="w-52">
          {targets.map((collection) => (
            <ContextMenuItem
              key={collection.id}
              disabled={Boolean(blockedReason)}
              onSelect={() => {
                if (!blockedReason) {
                  onMove(collection.id);
                }
              }}
            >
              <TaskGroupColorDot color={collection.color} />
              <span className="truncate">{getTaskGroupDisplayTitle(collection, titles)}</span>
            </ContextMenuItem>
          ))}
        </ContextMenuSubContent>
      </ContextMenuSub>
      {currentCollectionId && !inScheduled ? (
        <ContextMenuItem
          disabled={Boolean(blockedReason)}
          title={blockedReason}
          data-testid="task-remove-from-collection"
          onSelect={() => {
            if (!blockedReason) {
              onMove(null);
            }
          }}
        >
          {intl.formatMessage({ id: "taskGroup.removeFromGroup" })}
        </ContextMenuItem>
      ) : null}
      <ContextMenuSeparator />
    </>
  );
}
