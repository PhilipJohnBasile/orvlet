import { useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  describePermissionRequest,
  formatPermissionSummary,
} from "@/lib/permissionPresentation.js";
import {
  collectWaitingApprovalTasks,
  pickNextWaitingApproval,
  tasksFromSessionsIndexes,
  type WaitingApprovalTask,
} from "@/lib/waitingApprovals.js";
import { listLiveSessionsIndexes, observeAllSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";

function readWaitingApprovals(): WaitingApprovalTask[] {
  return collectWaitingApprovalTasks(tasksFromSessionsIndexes(listLiveSessionsIndexes()));
}

function sameWaiting(left: readonly WaitingApprovalTask[], right: readonly WaitingApprovalTask[]) {
  return (
    left.length === right.length &&
    left.every(
      (task, index) =>
        task.interactionId === right[index]?.interactionId && task.title === right[index]?.title,
    )
  );
}

/** Tasks waiting for approval in every project this window subscribes to (live sessions indexes). */
function useWaitingApprovals(): WaitingApprovalTask[] {
  const [waiting, setWaiting] = useState<WaitingApprovalTask[]>(readWaitingApprovals);
  useEffect(() => {
    const update = () => {
      const next = readWaitingApprovals();
      setWaiting((current) => (sameWaiting(current, next) ? current : next));
    };
    update();
    return observeAllSessionsIndexes(update);
  }, []);
  return waiting;
}

/**
 * Global "N tasks are waiting for your approval" row. It is visible whenever any task shown in this
 * window's sidebar is blocked on a tool approval, so a request is never orphaned in a collapsed
 * project or a task the user is not looking at. Clicking opens the next waiting task, where the
 * permission panel takes focus.
 */
export function WaitingApprovalsIndicator({
  activeTaskId,
  onOpenTask,
}: {
  activeTaskId: string | null | undefined;
  onOpenTask: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
}) {
  const { intl } = useOrvletIntl();
  const waiting = useWaitingApprovals();
  const next = pickNextWaitingApproval(waiting, activeTaskId);
  if (!next) return null;

  const label =
    waiting.length === 1
      ? intl.formatMessage({ id: "permission.waiting.one" })
      : intl.formatMessage({ id: "permission.waiting.many" }, { count: waiting.length });
  const nextSummary = formatPermissionSummary(
    describePermissionRequest({ toolName: next.toolName, input: undefined }),
    intl.formatMessage,
  );
  const nextTitle = next.title.trim();

  return (
    <Button
      variant="ghost"
      size="lg"
      data-testid="waiting-approvals-indicator"
      data-waiting-count={waiting.length}
      aria-label={`${label}. ${intl.formatMessage({ id: "permission.waiting.next" })}: ${nextTitle || nextSummary}`}
      title={nextTitle ? `${nextTitle} — ${nextSummary}` : nextSummary}
      onClick={() => onOpenTask(next.workspacePath, next.taskId, next.workspaceIdentity)}
      className="h-auto w-full justify-start gap-2 bg-brand/10 py-2 text-foreground hover:bg-brand/20 hover:text-foreground"
    >
      <ShieldAlert className="size-4 shrink-0 text-brand" />
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span className="truncate text-ui-base font-medium">{label}</span>
        <span className="truncate text-ui-sm font-normal text-foreground-subtle">
          {intl.formatMessage({ id: "permission.waiting.next" })}
          {": "}
          {nextTitle || nextSummary}
        </span>
      </span>
    </Button>
  );
}
