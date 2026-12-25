// A task nested under a parent that lives in another folder (row 2566, specs/nested-sessions-hierarchy.md,
// "Nesting across folders"). The row stays in its own project; the badge names where the parent is.
import type { OrvletTaskMeta } from "@orvlet/shared";
import { CornerDownRight } from "lucide-react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

function folderName(path: string): string {
  const parts = path.split(/[\\/]/u).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

export function TaskParentFolderBadge({ task }: { task: Pick<OrvletTaskMeta, "parentWorkspace" | "parentTaskId"> }) {
  const { intl } = useOrvletIntl();
  if (!task.parentTaskId || !task.parentWorkspace) return null;
  const folder = folderName(task.parentWorkspace.workspacePath);
  return (
    <span
      className="inline-flex shrink-0 items-center gap-0.5 rounded bg-muted px-1 text-ui-xs text-foreground-subtle"
      title={intl.formatMessage({ id: "taskNesting.parentFolderTitle" }, { path: task.parentWorkspace.workspacePath })}
      data-testid="task-parent-folder-badge"
    >
      <CornerDownRight aria-hidden="true" className="size-3" />
      {folder}
    </span>
  );
}
