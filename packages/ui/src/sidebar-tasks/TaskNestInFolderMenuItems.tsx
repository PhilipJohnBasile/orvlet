// Context-menu entries for nesting across folders (row 2566, specs/nested-sessions-hierarchy.md, "Nesting across folders").
import { CornerDownRight, CornerUpLeft } from "lucide-react";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { ContextMenuItem } from "@/components/ui/context-menu.js";
import { toast } from "@/components/ui/toast.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useNestInFolderStore } from "@/sidebar-tasks/nestInFolderStore.js";
import { setTaskTargetTree } from "@/sidebar-tasks/taskMutations.js";

export function TaskNestInFolderMenuItems({ task }: { task: OrvletTaskMeta }) {
  const { intl } = useOrvletIntl();
  const baseServices = useBaseWorkspaceServices();
  const open = useNestInFolderStore((state) => state.open);
  // Local projects only: a remote workspace never nests across folders.
  if (task.workspaceIdentity?.trim()) return null;
  return (
    <>
      <ContextMenuItem data-testid="task-nest-in-folder" onSelect={() => open(task)}>
        <CornerDownRight className="size-4" />
        {intl.formatMessage({ id: "taskNesting.nestInFolder" })}
      </ContextMenuItem>
      {task.parentWorkspace ? (
        <ContextMenuItem
          data-testid="task-nest-promote"
          onSelect={() =>
            void setTaskTargetTree({ task }, [{ taskId: task.taskId, parentTaskId: null, siblingOrder: 0 }], baseServices, new Map([[task.taskId, task]])).catch(() =>
              toast(intl.formatMessage({ id: "taskNesting.failed" })),
            )
          }
        >
          <CornerUpLeft className="size-4" />
          {intl.formatMessage({ id: "taskNesting.promote" })}
        </ContextMenuItem>
      ) : null}
    </>
  );
}
