// Task context-menu entries added by task triage (specs/sidebar-organization.md): Move up/down in
// Manual sort, Select all in view, and the task icon. The multi-row menu reuses the bulk list.
import type { OrvletTaskMeta } from "@orvlet/shared";
import { AlarmClock, AlarmClockOff, ArrowDown, ArrowUp, CheckCircle2, CheckSquare, Palette, Smile } from "lucide-react";
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useTaskPullRequestWatch } from "@/pull-request-watch/pullRequestWatchStore.js";
import { isTaskMarkedCompleted } from "@/lib/taskAttentionNavigation.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { TaskBulkActionItems } from "@/sidebar-tasks/TaskBulkActionItems.js";
import { useTaskTriageScope } from "@/sidebar-tasks/TaskTriageScope.js";
import { TASK_COLOR_CHOICES, TASK_ICON_CHOICES, useTaskDecorationsStore } from "@/sidebar-tasks/taskDecorations.js";
import { useTaskSelectionStore } from "@/sidebar-tasks/taskSelection.js";
import { TaskGroupColorDot } from "@/workspace-grouped-tasks/colors.js";

export function TaskTriageMenuItems({ task }: { task: OrvletTaskMeta }) {
  const { intl } = useOrvletIntl();
  const scope = useTaskTriageScope();
  const taskKey = buildTaskEntityKey(task);
  const currentIcon = useTaskDecorationsStore((state) => state.taskIcons[taskKey]);
  const setTaskIcon = useTaskDecorationsStore((state) => state.setTaskIcon);
  const currentColor = useTaskDecorationsStore((state) => state.taskColors[taskKey]);
  const setTaskColor = useTaskDecorationsStore((state) => state.setTaskColor);
  const selectAll = useTaskSelectionStore((state) => state.selectAll);
  // Row 3075: snooze a task with a watched pull request until the pull request changes.
  const watch = useTaskPullRequestWatch({ workspacePath: task.workspacePath, workspaceIdentity: task.workspaceIdentity, taskId: task.taskId });
  const watchService = useOptionalBaseWorkspaceServices()?.pullRequestWatchService ?? null;
  const snoozeState = watch?.snooze?.state;
  const canSnooze = Boolean(watch && watchService && !watch.paused && watch.facts?.state !== "merged" && watch.facts?.state !== "closed");
  const runSnooze = async (action: "snooze" | "clear") => {
    if (!watch || !watchService) return;
    try {
      const result = action === "snooze" ? await watchService.snoozeWatch({ watchId: watch.watchId }) : await watchService.clearSnooze({ watchId: watch.watchId });
      if (!result.ok) toast(result.error.message, { variant: "warning" });
      else if (action === "snooze") toast(intl.formatMessage({ id: "taskList.snoozed" }, { number: String(watch.number) }));
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { variant: "warning" });
    }
  };
  const reorderable = scope?.isReorderable() ?? false;
  const previous = reorderable ? scope?.neighborOf(task.taskId, -1) : null;
  const next = reorderable ? scope?.neighborOf(task.taskId, 1) : null;
  return (
    <>
      {reorderable ? (
        <>
          <ContextMenuItem
            data-testid="task-move-up"
            disabled={!previous}
            onSelect={() => previous && scope?.reorder(task.taskId, previous, "before")}
          >
            <ArrowUp className="size-4" />
            {intl.formatMessage({ id: "taskList.moveUp" })}
          </ContextMenuItem>
          <ContextMenuItem
            data-testid="task-move-down"
            disabled={!next}
            onSelect={() => next && scope?.reorder(task.taskId, next, "after")}
          >
            <ArrowDown className="size-4" />
            {intl.formatMessage({ id: "taskList.moveDown" })}
          </ContextMenuItem>
        </>
      ) : null}
      {scope ? (
        <ContextMenuItem data-testid="task-select-all" onSelect={() => selectAll()}>
          <CheckSquare className="size-4" />
          {intl.formatMessage({ id: "taskList.selectAllInView" })}
        </ContextMenuItem>
      ) : null}
      {watch && snoozeState === "snoozed" ? (
        <ContextMenuItem data-testid="task-snooze-end" onSelect={() => void runSnooze("clear")}>
          <AlarmClockOff className="size-4" />
          {intl.formatMessage({ id: "taskList.snoozeEnd" })}
        </ContextMenuItem>
      ) : watch && snoozeState === "woke" ? (
        <ContextMenuItem data-testid="task-snooze-dismiss" onSelect={() => void runSnooze("clear")}>
          <AlarmClockOff className="size-4" />
          {intl.formatMessage({ id: "taskList.snoozeDismiss" })}
        </ContextMenuItem>
      ) : canSnooze ? (
        <ContextMenuItem data-testid="task-snooze" onSelect={() => void runSnooze("snooze")}>
          <AlarmClock className="size-4" />
          {intl.formatMessage({ id: "taskList.snooze" })}
        </ContextMenuItem>
      ) : null}
      <ContextMenuSub>
        <ContextMenuSubTrigger data-testid="task-set-icon">
          <Smile className="size-4" />
          {intl.formatMessage({ id: "taskList.setIcon" })}
        </ContextMenuSubTrigger>
        <ContextMenuSubContent className="w-44">
          <div className="grid grid-cols-5 gap-0.5 p-0.5">
            {TASK_ICON_CHOICES.map((icon) => (
              <ContextMenuItem
                key={icon}
                aria-label={intl.formatMessage({ id: "taskList.iconLabel" }, { icon })}
                data-testid={`task-icon-choice-${icon}`}
                className="justify-center px-0"
                onSelect={() => setTaskIcon(taskKey, icon)}
              >
                <span aria-hidden="true">{icon}</span>
              </ContextMenuItem>
            ))}
          </div>
          {currentIcon ? (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem data-testid="task-remove-icon" onSelect={() => setTaskIcon(taskKey, null)}>
                {intl.formatMessage({ id: "taskList.removeIcon" })}
              </ContextMenuItem>
            </>
          ) : null}
        </ContextMenuSubContent>
      </ContextMenuSub>
      <ContextMenuSub>
        <ContextMenuSubTrigger data-testid="task-set-color">
          <Palette className="size-4" />
          {intl.formatMessage({ id: "taskList.colorTag" })}
        </ContextMenuSubTrigger>
        <ContextMenuSubContent className="w-40">
          {TASK_COLOR_CHOICES.map((color) => (
            <ContextMenuItem key={color} data-testid={`task-color-choice-${color}`} onSelect={() => setTaskColor(taskKey, color)}>
              <TaskGroupColorDot color={color} />
              {intl.formatMessage({ id: `taskGroup.color.${color}` })}
              {currentColor === color ? <span className="ml-auto text-foreground-subtle">✓</span> : null}
            </ContextMenuItem>
          ))}
          {currentColor ? (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem data-testid="task-remove-color" onSelect={() => setTaskColor(taskKey, null)}>
                {intl.formatMessage({ id: "taskList.removeColorTag" })}
              </ContextMenuItem>
            </>
          ) : null}
        </ContextMenuSubContent>
      </ContextMenuSub>
      <ContextMenuSeparator />
    </>
  );
}

/** Context menu for a right-click on a selected row while more than one task is selected. */
export function TaskBulkContextMenuContent() {
  return (
    <ContextMenuContent className="w-52" data-testid="sidebar-bulk-context-menu">
      <TaskBulkActionItems kind="context" />
    </ContextMenuContent>
  );
}

/** True when the right-clicked task is part of a multi-task selection. */
export function useIsBulkContextTarget(task: OrvletTaskMeta | null): boolean {
  const key = task ? buildTaskEntityKey(task) : null;
  return useTaskSelectionStore(
    (state) => key !== null && state.selectedKeys.length > 1 && state.selectedKeys.includes(key),
  );
}

/** The task's icon shown before its title, when set. */
export function TaskIconBadge({ task }: { task: OrvletTaskMeta }) {
  const { intl } = useOrvletIntl();
  const icon = useTaskDecorationsStore((state) => state.taskIcons[buildTaskEntityKey(task)]);
  if (!icon) return null;
  return (
    <span
      role="img"
      aria-label={intl.formatMessage({ id: "taskList.iconLabel" }, { icon })}
      data-task-icon="true"
      className="shrink-0 text-ui-base leading-none"
    >
      {icon}
    </span>
  );
}

/** The task's color tag as a dot next to its name, when set (specs/app-ui-refresh-2026-10.md §5). */
export function TaskColorBadge({ task }: { task: OrvletTaskMeta }) {
  const { intl } = useOrvletIntl();
  const color = useTaskDecorationsStore((state) => state.taskColors[buildTaskEntityKey(task)]);
  if (!color) return null;
  const label = intl.formatMessage({ id: "taskList.colorTagLabel" }, { color: intl.formatMessage({ id: `taskGroup.color.${color}` }) });
  return (
    <span role="img" aria-label={label} title={label} data-task-color={color} className="flex shrink-0 items-center">
      <TaskGroupColorDot color={color} />
    </span>
  );
}

/** A check before the title of a task the user marked completed (specs/task-quick-actions.md §3). */
export function TaskCompletedBadge({ task }: { task: OrvletTaskMeta }) {
  const { intl } = useOrvletIntl();
  if (!isTaskMarkedCompleted(task)) return null;
  const label = intl.formatMessage({ id: "taskQuickActions.completedLabel" });
  return (
    <span data-task-completed="true" className="flex shrink-0 items-center text-success" title={label}>
      <CheckCircle2 className="size-3.5" aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </span>
  );
}
