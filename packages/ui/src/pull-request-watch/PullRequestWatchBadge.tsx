// Compact derived PR status for watched tasks (specs/pull-request-watch.md "Derived status").
import {
  PULL_REQUEST_WATCH_STATUS_LABEL,
  type PullRequestWatchStatus,
  type PullRequestWatchView,
} from "@orvlet/shared";
import {
  CheckCircle2Icon,
  CircleDashedIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestIcon,
  PauseCircleIcon,
  XCircleIcon,
} from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { useTaskPullRequestWatch } from "@/pull-request-watch/pullRequestWatchStore.js";

const STATUS_TONE: Record<PullRequestWatchStatus, string> = {
  unknown: "text-foreground-subtle",
  merged: "text-foreground-subtle",
  closed: "text-foreground-subtle",
  "ci-failing": "text-destructive",
  conflicts: "text-destructive",
  "changes-requested": "text-warning",
  "checks-pending": "text-warning",
  mergeable: "text-success",
  approved: "text-success",
  "review-pending": "text-foreground-subtle",
};

const STATUS_ICON: Record<PullRequestWatchStatus, typeof GitPullRequestIcon> = {
  unknown: GitPullRequestIcon,
  merged: GitMergeIcon,
  closed: GitPullRequestClosedIcon,
  "ci-failing": XCircleIcon,
  conflicts: XCircleIcon,
  "changes-requested": GitPullRequestIcon,
  "checks-pending": CircleDashedIcon,
  mergeable: CheckCircle2Icon,
  approved: CheckCircle2Icon,
  "review-pending": GitPullRequestIcon,
};

/** Label shown for a watch: the derived status, or why there are no facts. */
export function describePullRequestWatch(view: PullRequestWatchView): { label: string; paused: boolean } {
  if (view.paused?.reason === "merged" || view.paused?.reason === "closed") {
    // A finished pull request keeps its outcome after a restart, when no facts were read yet.
    return { label: PULL_REQUEST_WATCH_STATUS_LABEL[view.paused.reason], paused: false };
  }
  if (view.paused) return { label: "Watch paused", paused: true };
  if (view.status === "unknown") {
    return { label: view.leaseHeldElsewhere ? "Watched in another window" : "Waiting for first check", paused: false };
  }
  return { label: PULL_REQUEST_WATCH_STATUS_LABEL[view.status], paused: false };
}

export function PullRequestWatchStatusBadge({
  view,
  compact = false,
  className,
}: {
  view: PullRequestWatchView;
  compact?: boolean;
  className?: string;
}) {
  const { label, paused } = describePullRequestWatch(view);
  const shownStatus =
    view.paused?.reason === "merged" || view.paused?.reason === "closed" ? view.paused.reason : view.status;
  const Icon = paused ? PauseCircleIcon : STATUS_ICON[shownStatus];
  const tone = paused ? "text-warning" : STATUS_TONE[shownStatus];
  const title = `Pull request #${view.number}: ${label}${view.paused?.message ? ` (${view.paused.message})` : ""}`;
  return (
    <span
      data-testid="pr-watch-status-badge"
      data-pr-watch-status={paused ? "paused" : shownStatus}
      title={title}
      aria-label={title}
      className={cn("inline-flex shrink-0 items-center gap-1 text-ui-xs", tone, className)}
    >
      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
      {compact ? null : <span className="truncate">{`#${view.number} ${label}`}</span>}
    </span>
  );
}

/** Renders nothing unless the task has a watch. */
export function PullRequestWatchBadge({
  workspacePath,
  workspaceIdentity,
  taskId,
  compact = false,
  className,
}: {
  workspacePath: string;
  workspaceIdentity?: string | null;
  taskId: string | null | undefined;
  compact?: boolean;
  className?: string;
}) {
  const view = useTaskPullRequestWatch({ workspacePath, workspaceIdentity, taskId });
  if (!view) return null;
  const wake = view.snooze?.state === "woke" ? view.snooze : null;
  return (
    <>
      <PullRequestWatchStatusBadge view={view} compact={compact} className={className} />
      {wake?.note ? (
        // Row 3075: the one note naming what changed; the snooze context menu dismisses it.
        <span
          data-testid="pr-snooze-note"
          title={`Woke up: ${wake.note}`}
          className="inline-flex min-w-0 max-w-[14rem] shrink items-center truncate rounded-md bg-warning/10 px-1.5 text-ui-xs text-warning"
        >
          {`Woke up: ${wake.note}`}
        </span>
      ) : null}
    </>
  );
}
