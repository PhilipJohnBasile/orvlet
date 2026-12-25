// Confirmation prompt for archive risk guards (specs/sidebar-organization.md, "Archive guards").
import type { IServiceAccessor } from "@orvlet/services";
import type { OrvletTaskMeta } from "@orvlet/shared";
import type { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import {
  findTasksWithUncommittedChanges,
  resolveTaskArchiveRisks,
  summarizeTaskArchiveRisks,
} from "@/sidebar-tasks/taskArchiveGuard.js";

type ConfirmFn = ReturnType<typeof useConfirmDialog>;

export interface ArchiveConfirmation {
  title: string;
  description: string;
}

/** Confirms archiving when any task is running, has uncommitted worktree changes or is scheduled. */
export async function confirmArchiveRisks(params: {
  tasks: readonly OrvletTaskMeta[];
  baseServices: IServiceAccessor;
  intl: IntlInstance;
  confirm: ConfirmFn;
  scopeConfirmation?: ArchiveConfirmation;
}): Promise<boolean> {
  const { intl } = params;
  const dirty = await findTasksWithUncommittedChanges(params.tasks, params.baseServices.gitService);
  const summary = summarizeTaskArchiveRisks(
    params.tasks.map((task) =>
      resolveTaskArchiveRisks(task, { hasUncommittedChanges: dirty.has(buildTaskEntityKey(task)) }),
    ),
  );
  if (summary.total === 0 && !params.scopeConfirmation) return true;
  const reasons = [
    summary.running > 0
      ? intl.formatMessage({ id: "taskList.archiveGuardRunning" }, { count: String(summary.running) })
      : null,
    summary.uncommittedChanges > 0
      ? intl.formatMessage(
          { id: "taskList.archiveGuardUncommitted" },
          { count: String(summary.uncommittedChanges) },
        )
      : null,
    summary.scheduled > 0
      ? intl.formatMessage({ id: "taskList.archiveGuardScheduled" }, { count: String(summary.scheduled) })
      : null,
  ].filter((reason): reason is string => reason !== null);
  const riskDescription = [
    reasons.length > 0
      ? intl.formatMessage({ id: "taskList.archiveGuardDescription" }, { reasons: reasons.join(", ") })
      : "",
    summary.uncommittedChanges > 0 ? intl.formatMessage({ id: "taskList.archiveGuardWorktreeKept" }) : "",
  ]
    .filter(Boolean)
    .join(" ");
  return params.confirm({
    title:
      params.scopeConfirmation?.title ??
      intl.formatMessage({
        id: params.tasks.length === 1 ? "taskList.archiveGuardTitleOne" : "taskList.archiveGuardTitle",
      }),
    description: [params.scopeConfirmation?.description, riskDescription].filter(Boolean).join(" "),
    confirmLabel: intl.formatMessage({ id: "taskList.archiveGuardConfirm" }),
    testId: "sidebar-archive-guard-dialog",
  });
}
