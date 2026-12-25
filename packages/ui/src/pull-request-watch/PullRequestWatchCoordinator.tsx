// One per window: mirrors the Local Host's watches, tells the user when a watch sends a follow-up
// or stops after the attempt limit, and asks before every merge (specs/pull-request-watch.md).
import { useEffect, useMemo, useState } from "react";
import {
  PULL_REQUEST_WATCH_SIGNAL_LABEL,
  type PullRequestWatchChangeEvent,
  type PullRequestWatchView,
} from "@orvlet/shared";
import { LoaderIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { deliverTaskNotification } from "@/notification-center/taskNotificationDelivery.js";
import { coalesceWorkerNotification } from "@/project-overview/projectOverviewModel.js";
import { readProjectNotificationContext } from "@/project-overview/useProjectOverview.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";
import { usePullRequestWatchStore } from "@/pull-request-watch/pullRequestWatchStore.js";
import { useOrvletStore } from "@/store/StoreProvider.js";
import { usePullRequestAutoArchive } from "@/pull-request-watch/usePullRequestAutoArchive.js";
import { addPullRequestMergeDialogListener } from "@/pull-request-watch/mergeDialogRequests.js";

const FOLLOW_UP_TOAST: Record<NonNullable<PullRequestWatchChangeEvent["followUp"]>, string> = {
  ci: "Sent the failing CI details",
  conflict: "Asked the task to resolve merge conflicts",
  review: "Sent new review comments",
};

/** Wakes already announced in this window (watchId:wokeAt), so a later change event does not repeat the toast. */
const announcedWakes = new Set<string>();

const METHOD_LABEL = { merge: "Create a merge commit", squash: "Squash and merge", rebase: "Rebase and merge" } as const;

function MergeConfirmationDialog({
  view,
  onDone,
}: {
  view: PullRequestWatchView;
  onDone: () => void;
}) {
  const service = useOptionalBaseWorkspaceServices()?.pullRequestWatchService ?? null;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const offer = view.mergeOffer;
  if (!offer || !service) return null;

  const decline = async () => {
    setPending(true);
    setError(null);
    try {
      const result = await service.declineMerge({ watchId: view.watchId });
      if (!result.ok) setError(result.error.message);
      else onDone();
    } catch (nextError) {
      setError(getErrorMessage(nextError));
    } finally {
      setPending(false);
    }
  };
  const merge = async () => {
    setPending(true);
    setError(null);
    try {
      const result = await service.confirmMerge({ watchId: view.watchId, headSha: offer.headSha });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      toast(`Merged pull request #${view.number}.`);
      onDone();
    } catch (nextError) {
      setError(getErrorMessage(nextError));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && void decline()}>
      <DialogContent className="max-w-lg gap-4" data-testid="pr-watch-merge-dialog">
        <DialogHeader>
          <DialogTitle>{`Merge pull request #${view.number}?`}</DialogTitle>
          <DialogDescription>
            Checks pass and the pull request can be merged. Orvlet asks every time; nothing is merged
            unless you choose Merge.
          </DialogDescription>
        </DialogHeader>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-ui-base">
          <dt className="text-foreground-subtle">Title</dt>
          <dd className="min-w-0 truncate">{view.title}</dd>
          <dt className="text-foreground-subtle">Branches</dt>
          <dd className="min-w-0 truncate">
            <code>{view.headRefName}</code> → <code>{view.baseRefName}</code>
          </dd>
          <dt className="text-foreground-subtle">Method</dt>
          <dd>{METHOD_LABEL[offer.method]}</dd>
          <dt className="text-foreground-subtle">Head commit</dt>
          <dd>
            <code>{offer.headSha.slice(0, 12)}</code>
          </dd>
        </dl>
        {error ? <p className="text-ui-base text-destructive">{error}</p> : null}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={pending} onClick={() => void decline()}>
            Not now
          </Button>
          <Button type="button" disabled={pending} onClick={() => void merge()} data-testid="pr-watch-merge-confirm">
            {pending ? <LoaderIcon className="animate-spin" /> : null}
            Merge
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function PullRequestWatchCoordinator() {
  const service = useOptionalBaseWorkspaceServices()?.pullRequestWatchService ?? null;
  const platform = useOptionalPlatform();
  const notificationEnabled = useOrvletStore((state) => state.notificationEnabled);
  const watches = usePullRequestWatchStore((state) => state.watches);
  const [answeredOffers, setAnsweredOffers] = useState<ReadonlySet<string>>(() => new Set());
  // The Agent Manager board's Merge… brings this same confirmation to the front for one watch.
  const [requestedWatchId, setRequestedWatchId] = useState<string | null>(null);
  useEffect(
    () =>
      addPullRequestMergeDialogListener((watchId) => {
        const view = usePullRequestWatchStore.getState().watches[watchId];
        if (!view?.ownedByThisHost || !view.mergeOffer) return false;
        const offerKey = `${watchId}:${view.mergeOffer.headSha}`;
        setAnsweredOffers((previous) => {
          if (!previous.has(offerKey)) return previous;
          const next = new Set(previous);
          next.delete(offerKey);
          return next;
        });
        setRequestedWatchId(watchId);
        return true;
      }),
    [],
  );
  // Archive the task when its PR merges or closes (specs/task-quick-actions.md §2).
  usePullRequestAutoArchive(service, watches);

  useEffect(() => {
    const store = usePullRequestWatchStore.getState();
    if (!service) {
      store.setAvailable(false);
      store.replaceAll([]);
      return;
    }
    let disposed = false;
    const subscription = service.onDidChangeWatch((event) => {
      const current = usePullRequestWatchStore.getState();
      if (event.watch) current.upsert(event.watch);
      else current.remove(event.watchId);
      const view = event.watch;
      if (!view || !view.ownedByThisHost) return;
      if (event.followUp) {
        toast(`${FOLLOW_UP_TOAST[event.followUp]} for pull request #${view.number}.`, { variant: "info" });
      }
      // Row 3075: a snoozed task woke; one toast names what changed (the row keeps the same note).
      if (view.snooze?.state === "woke" && view.snooze.note && !announcedWakes.has(`${view.watchId}:${view.snooze.wokeAt ?? 0}`)) {
        announcedWakes.add(`${view.watchId}:${view.snooze.wokeAt ?? 0}`);
        toast(`Task for pull request #${view.number} woke up. ${view.snooze.note} Resume watching to let the agent react.`, { variant: "info", durationMs: 12_000 });
      }
      if (event.exhausted) {
        const what = PULL_REQUEST_WATCH_SIGNAL_LABEL[event.exhausted];
        const body = `Orvlet stopped ${what} for pull request #${view.number} after the attempt limit. Open the Git pane to reset attempts.`;
        toast(body, { variant: "warning", durationMs: 12_000 });
        if (notificationEnabled) {
          // Also listed in the notification center (specs/notification-center.md).
          deliverTaskNotification(
            platform,
            // A worker thread's notice becomes its project's (ledger row 1837).
            coalesceWorkerNotification(
              {
                taskId: view.taskId,
                status: "failed",
                title: `Pull request #${view.number} needs you`,
                body,
              },
              readProjectNotificationContext(),
            ),
            { source: "pullRequestWatch" },
          );
        }
      }
    });
    void service
      .listWatches()
      .then((views) => {
        if (disposed) return;
        const current = usePullRequestWatchStore.getState();
        current.replaceAll(views);
        current.setAvailable(true);
      })
      .catch((error: unknown) => {
        // A Host without the watch service (for example a remote-only window) has no watches.
        logger.warn("[pr-watch] could not list pull request watches", { error: getErrorMessage(error) });
        if (!disposed) usePullRequestWatchStore.getState().setAvailable(false);
      });
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [notificationEnabled, platform, service]);

  const offerView = useMemo(() => {
    const eligible = (view: PullRequestWatchView | undefined): view is PullRequestWatchView =>
      Boolean(
        view?.ownedByThisHost &&
          view.mergeOffer &&
          !answeredOffers.has(`${view.watchId}:${view.mergeOffer.headSha}`),
      );
    const requested = requestedWatchId ? watches[requestedWatchId] : undefined;
    if (eligible(requested)) return requested;
    return Object.values(watches).find(eligible) ?? null;
  }, [answeredOffers, requestedWatchId, watches]);

  if (!offerView?.mergeOffer) return null;
  const offerKey = `${offerView.watchId}:${offerView.mergeOffer.headSha}`;
  return (
    <MergeConfirmationDialog
      key={offerKey}
      view={offerView}
      onDone={() => setAnsweredOffers((previous) => new Set(previous).add(offerKey))}
    />
  );
}
