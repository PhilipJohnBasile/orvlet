// Mark as completed and Turn into skill… as context-menu rows for menus that do not use
// TaskActionMenuContent (the Collections view; specs/task-quick-actions.md §1, §3).
import type { OrvletTaskMeta } from "@orvlet/shared";
import { ContextMenuItem } from "@/components/ui/context-menu.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useTaskLifecycleActions } from "@/sidebar-tasks/useTaskLifecycleActions.js";

export function TaskLifecycleContextMenuItems({
  task,
  disabledReason,
}: {
  task: OrvletTaskMeta;
  disabledReason?: string;
}) {
  const { intl } = useOrvletIntl();
  const lifecycle = useTaskLifecycleActions(task, { running: task.status === "running" });
  if (!lifecycle) return null;
  const skillReason = disabledReason ?? lifecycle.turnIntoSkillDisabledReason;
  return (
    <>
      <ContextMenuItem
        data-testid="task-menu-toggle-completed"
        disabled={Boolean(disabledReason)}
        title={disabledReason}
        onSelect={() => {
          if (!disabledReason) lifecycle.onToggleCompleted();
        }}
      >
        {intl.formatMessage({
          id: lifecycle.isCompleted ? "taskQuickActions.markNotCompleted" : "taskQuickActions.markCompleted",
        })}
      </ContextMenuItem>
      {lifecycle.onTurnIntoSkill ? (
        <ContextMenuItem
          data-testid="task-menu-turn-into-skill"
          disabled={Boolean(skillReason)}
          title={skillReason}
          onSelect={() => {
            if (!skillReason) lifecycle.onTurnIntoSkill?.();
          }}
        >
          {intl.formatMessage({ id: "taskQuickActions.turnIntoSkill" })}
        </ContextMenuItem>
      ) : null}
    </>
  );
}
