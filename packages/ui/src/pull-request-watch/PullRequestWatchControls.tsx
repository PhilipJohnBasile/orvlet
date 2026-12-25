// "Watch this PR" in the Git pane's pull request section (specs/pull-request-watch.md "Creating a watch").
import { useEffect, useState } from "react";
import {
  PULL_REQUEST_WATCH_SIGNAL_LABEL,
  isRemoteWorkspaceIdentity,
  type PullRequestAutoArchiveOutcome,
  type PullRequestMergeMethod,
  type PullRequestWatchAutoMerge,
  type PullRequestWatchReactions,
  type PullRequestWatchSignalKind,
  type PullRequestWatchView,
} from "@orvlet/shared";
import { EyeIcon, LoaderIcon, RefreshCw, RotateCcwIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Label } from "@/components/ui/label.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { runOptimisticPullRequestAction } from "@/git-action-menu/optimisticPullRequestAction.js";
import { createOptimisticPullRequestWatchView } from "@/git-action-menu/pullRequestOptimisticHelpers.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { PullRequestWatchStatusBadge } from "@/pull-request-watch/PullRequestWatchBadge.js";
import {
  usePullRequestWatchStore,
  useTaskPullRequestWatch,
} from "@/pull-request-watch/pullRequestWatchStore.js";

const DEFAULT_REACTIONS: PullRequestWatchReactions = {
  fixFailingCi: true,
  addressReviewComments: true,
  resolveMergeConflicts: true,
};
const DEFAULT_AUTO_MERGE: PullRequestWatchAutoMerge = { enabled: false, method: "squash" };

const REACTION_LABELS: Array<{ key: keyof PullRequestWatchReactions; label: string; kind: PullRequestWatchSignalKind }> = [
  { key: "fixFailingCi", label: "Fix failing CI", kind: "ci" },
  { key: "addressReviewComments", label: "Address review comments", kind: "review" },
  { key: "resolveMergeConflicts", label: "Resolve merge conflicts", kind: "conflict" },
];

const METHOD_OPTIONS: Array<{ value: PullRequestMergeMethod; label: string }> = [
  { value: "squash", label: "Squash and merge" },
  { value: "merge", label: "Create a merge commit" },
  { value: "rebase", label: "Rebase and merge" },
];

function unavailableReason(params: {
  taskId: string | null | undefined;
  workspaceIdentity?: string;
  hasService: boolean;
  prOpen: boolean;
}): string | null {
  if (params.workspaceIdentity && isRemoteWorkspaceIdentity(params.workspaceIdentity)) {
    return "Watching is available for local projects.";
  }
  if (!params.hasService) return "Watching is not available in this window.";
  if (!params.taskId) return "Open a task in this project to watch its pull request.";
  if (!params.prOpen) return "Only open pull requests can be watched.";
  return null;
}

const AUTO_ARCHIVE_OUTCOME_TEXT: Record<PullRequestAutoArchiveOutcome, string> = {
  archived: "The task was archived when the PR ended.",
  "skipped-running": "Not archived: the task was running.",
  "skipped-dirty": "Not archived: the task had uncommitted changes.",
  "skipped-scheduled": "Not archived: an automation created the task.",
  "task-missing": "Not archived: the task no longer exists.",
  failed: "Archiving the task failed.",
};

export function PullRequestWatchControls({
  workspacePath,
  workspaceIdentity,
  taskId,
  number,
  prOpen,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string | null | undefined;
  number: number;
  prOpen: boolean;
}) {
  const service = useOptionalBaseWorkspaceServices()?.pullRequestWatchService ?? null;
  const available = usePullRequestWatchStore((state) => state.available);
  const storeView = useTaskPullRequestWatch({ workspacePath, workspaceIdentity, taskId });
  // Optimistic watch override (specs/runtime-and-ui-performance.md §4): undefined follows storeView,
  // null represents an optimistic removal, and a view object represents an optimistic add/update.
  const [optimisticWatch, setOptimisticWatch] = useState<PullRequestWatchView | null | undefined>(undefined);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setOptimisticWatch(undefined);
  }, [storeView, workspacePath, workspaceIdentity, taskId, number]);
  const view = optimisticWatch === undefined ? storeView : optimisticWatch;
  const reason = unavailableReason({ taskId, workspaceIdentity, hasService: Boolean(service) && available, prOpen });
  const watchedOtherPr = view !== null && view.number !== number;

  const run = async (label: string, operation: () => Promise<{ ok: true; value?: PullRequestWatchView } | { ok: false; error: { message: string } } | void>) => {
    setPending(label);
    setError(null);
    try {
      const result = await operation();
      if (result && !result.ok) setError(result.error.message);
      else if (result?.value) usePullRequestWatchStore.getState().upsert(result.value);
    } catch (nextError) {
      setError(getErrorMessage(nextError));
    } finally {
      setPending(null);
    }
  };

  const runOptimistic = (
    label: string,
    nextOptimisticView: PullRequestWatchView | null,
    operation: () => Promise<{ ok: true; value?: PullRequestWatchView } | { ok: false; error: { message: string } } | void>,
    onCommitted?: () => void,
  ) => {
    void runOptimisticPullRequestAction({
      captureSnapshot: () => optimisticWatch,
      applyOptimistic: () => setOptimisticWatch(nextOptimisticView),
      execute: async () => {
        const result = await operation();
        if (result && !result.ok) {
          throw new Error(result.error.message);
        }
        return result;
      },
      commit: (result) => {
        if (result?.value) {
          usePullRequestWatchStore.getState().upsert(result.value);
        }
        setOptimisticWatch(undefined);
        onCommitted?.();
      },
      rollback: (previous) => {
        setOptimisticWatch(previous);
      },
      onPendingChange: (isPending) => setPending(isPending ? label : null),
      onError: setError,
      fallbackErrorMessage: "Could not update pull request watch.",
    });
  };

  const toggle = (checked: boolean) => {
    if (!service || !taskId) return;
    if (!checked && view) {
      const watchId = view.watchId;
      const watchedNumber = view.number;
      runOptimistic(
        "toggle",
        null,
        async () => {
          await service.removeWatch({ watchId });
        },
        () => {
          usePullRequestWatchStore.getState().remove(watchId);
          toast(`Stopped watching pull request #${watchedNumber}.`);
        },
      );
      return;
    }
    const pendingView = createOptimisticPullRequestWatchView({
      workspacePath,
      workspaceIdentity,
      taskId,
      number,
      reactions: DEFAULT_REACTIONS,
      autoMerge: DEFAULT_AUTO_MERGE,
    });
    runOptimistic("toggle", pendingView, () =>
      service.setWatch({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        taskId,
        number,
        reactions: DEFAULT_REACTIONS,
        autoMerge: DEFAULT_AUTO_MERGE,
      }),
    );
  };

  const updateReactions = (next: PullRequestWatchReactions) => {
    if (!service || !view) return;
    runOptimistic("reactions", { ...view, reactions: next }, () =>
      service.updateWatch({ watchId: view.watchId, reactions: next }),
    );
  };
  const updateAutoMerge = (next: PullRequestWatchAutoMerge) => {
    if (!service || !view) return;
    runOptimistic("merge", { ...view, autoMerge: next }, () =>
      service.updateWatch({ watchId: view.watchId, autoMerge: next }),
    );
  };
  const updateAutoArchive = (enabled: boolean) => {
    if (!service || !view) return;
    runOptimistic(
      "archive",
      { ...view, autoArchive: { ...(view.autoArchive ?? { state: "pending" as const }), enabled } },
      () => service.updateWatch({ watchId: view.watchId, autoArchive: enabled }),
    );
  };

  const exhausted = view
    ? (Object.keys(view.signals) as PullRequestWatchSignalKind[]).filter((kind) => view.signals[kind].exhausted)
    : [];
  const pausedForError = view?.paused && (view.paused.reason === "error" || view.paused.reason === "user");

  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-border px-2 py-2"
      data-testid="pr-watch-controls"
      data-optimistic-pending={pending !== null ? "true" : undefined}
    >
      <div className="flex items-center gap-2">
        <EyeIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
        <Label htmlFor="pr-watch-toggle" className="text-ui-base">
          Watch this PR
        </Label>
        {pending === "toggle" ? <LoaderIcon className="size-3.5 animate-spin text-foreground-subtle" /> : null}
        <Switch
          id="pr-watch-toggle"
          className="ml-auto"
          checked={view !== null && !watchedOtherPr}
          disabled={Boolean(reason) || pending !== null || watchedOtherPr}
          onCheckedChange={toggle}
          data-testid="pr-watch-toggle"
        />
      </div>
      {reason ? <p className="text-ui-sm text-foreground-subtle">{reason}</p> : null}
      {watchedOtherPr && view ? (
        <p className="text-ui-sm text-foreground-subtle">
          {`This task already watches pull request #${view.number}. Stop that watch first.`}
        </p>
      ) : null}
      {!view && !reason ? (
        <p className="text-ui-sm text-foreground-subtle">
          When on, Orvlet checks this pull request at the interval in Settings → Automations and sends
          failing CI, review comments and merge conflicts to this task as follow-up turns.
        </p>
      ) : null}
      {view && !watchedOtherPr ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <PullRequestWatchStatusBadge view={view} />
            {view.snooze?.state === "snoozed" ? (
              <span className="text-ui-sm text-foreground-subtle" data-testid="pr-watch-snoozed">
                Snoozed until the pull request changes. No agent runs meanwhile.
              </span>
            ) : null}
            {view.snooze?.state === "woke" && view.snooze.note ? (
              <span className="text-ui-sm text-warning" data-testid="pr-watch-woke">{`Woke up: ${view.snooze.note} Resume to let the agent react.`}</span>
            ) : null}
            {view.lastFollowUp ? (
              <span className="text-ui-sm text-foreground-subtle">
                {`Last follow-up: ${PULL_REQUEST_WATCH_SIGNAL_LABEL[view.lastFollowUp.kind]}, ${new Date(view.lastFollowUp.at).toLocaleTimeString()}`}
              </span>
            ) : null}
            {!view.paused ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="ml-auto"
                disabled={pending !== null || !service}
                onClick={() => void run("check", () => service!.checkNow({ watchId: view.watchId }))}
                data-testid="pr-watch-check-now"
              >
                <RefreshCw className={pending === "check" ? "animate-spin" : undefined} />
                Check now
              </Button>
            ) : null}
          </div>
          {view.paused ? (
            <div className="flex items-center gap-2" data-testid="pr-watch-paused">
              <p className="text-ui-sm text-foreground">{view.paused.message}</p>
              {pausedForError ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="ml-auto"
                  disabled={pending !== null || !service}
                  onClick={() => void run("resume", () => service!.resumeWatch({ watchId: view.watchId }))}
                  data-testid="pr-watch-resume"
                >
                  Resume
                </Button>
              ) : null}
            </div>
          ) : null}
          {exhausted.length > 0 ? (
            <div className="flex items-center gap-2" data-testid="pr-watch-exhausted">
              <p className="text-ui-sm text-foreground">
                {`Stopped ${exhausted.map((kind) => PULL_REQUEST_WATCH_SIGNAL_LABEL[kind]).join(" and ")} after the attempt limit.`}
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="ml-auto"
                disabled={pending !== null || !service}
                onClick={() => void run("reset", () => service!.resetAttempts({ watchId: view.watchId }))}
                data-testid="pr-watch-reset-attempts"
              >
                <RotateCcwIcon />
                Reset attempts
              </Button>
            </div>
          ) : null}
          {view.lastError && !view.paused ? (
            <p className="text-ui-sm text-destructive">{view.lastError}</p>
          ) : null}
          <fieldset className="flex flex-col gap-1.5" disabled={pending !== null}>
            <legend className="sr-only">Reactions</legend>
            {REACTION_LABELS.map((entry) => (
              <label key={entry.key} className="flex items-center gap-2 text-ui-base text-foreground">
                <Checkbox
                  checked={view.reactions[entry.key]}
                  onCheckedChange={(checked) =>
                    updateReactions({ ...view.reactions, [entry.key]: checked === true })
                  }
                  data-testid={`pr-watch-reaction-${entry.kind}`}
                />
                {entry.label}
                {view.signals[entry.kind].attempts > 0 ? (
                  <span className="text-ui-sm text-foreground-subtle">
                    {`(${view.signals[entry.kind].attempts} ${view.signals[entry.kind].attempts === 1 ? "attempt" : "attempts"})`}
                  </span>
                ) : null}
              </label>
            ))}
            <label className="flex items-center gap-2 text-ui-base text-foreground">
              <Checkbox
                checked={view.autoMerge.enabled}
                onCheckedChange={(checked) => updateAutoMerge({ ...view.autoMerge, enabled: checked === true })}
                data-testid="pr-watch-auto-merge"
              />
              Offer to merge when ready
            </label>
            {view.autoMerge.enabled ? (
              <div className="flex items-center gap-2 pl-6">
                <Select
                  value={view.autoMerge.method}
                  onValueChange={(value) =>
                    updateAutoMerge({ ...view.autoMerge, method: value as PullRequestMergeMethod })
                  }
                >
                  <SelectTrigger className="h-7 w-48" aria-label="Merge method" data-testid="pr-watch-merge-method">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {METHOD_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <span className="text-ui-sm text-foreground-subtle">Asks before every merge.</span>
              </div>
            ) : null}
            {/* specs/task-quick-actions.md §2 */}
            <label className="flex items-center gap-2 text-ui-base text-foreground">
              <Checkbox
                checked={view.autoArchive?.enabled === true}
                onCheckedChange={(checked) => updateAutoArchive(checked === true)}
                disabled={!service}
                data-testid="pr-watch-auto-archive"
              />
              Archive the task when the PR merges or closes
            </label>
            {view.autoArchive?.state === "done" && view.autoArchive.outcome ? (
              <span className="pl-6 text-ui-sm text-foreground-subtle" data-testid="pr-watch-auto-archive-outcome">
                {AUTO_ARCHIVE_OUTCOME_TEXT[view.autoArchive.outcome]}
              </span>
            ) : null}
          </fieldset>
        </div>
      ) : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive" data-testid="pr-watch-error">{error}</p> : null}
    </div>
  );
}
