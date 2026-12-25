// End-of-turn walkthrough card (specs/task-walkthrough.md, "Presentation"): collapsed it shows the
// summary and check chips; expanded, the full evidence and its turn/task scope.
import { AlertCircleIcon, ChevronRightIcon, ListChecksIcon, Loader2Icon } from "lucide-react";
import { unverifiedWalkthroughClaims } from "@orvlet/shared";
import { quietRowChevronClass, quietRowClass, quietRowIconClass } from "@/components/ui/quiet-row.js";
import { cn } from "@/components/lib/utils.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { useTaskQueryCacheStore } from "@/store/taskQueryCacheStore.js";
import { useSessionAnnotations } from "@/v4/SessionAnnotationsContext.js";
import { useRememberedDisclosure } from "@/v4/rememberedDisclosure.js";
import { TaskWalkthroughView } from "@/walkthrough/TaskWalkthroughView.js";
import { useTaskWalkthrough, WalkthroughActions } from "@/walkthrough/useTaskWalkthrough.js";
import {
  CLAIM_VERDICT_LABELS,
  checkChips,
  walkthroughSummary,
} from "@/walkthrough/walkthroughText.js";

export function TaskWalkthroughCard({ turnId }: { turnId: string }) {
  const annotations = useSessionAnnotations();
  // A remote task's walkthrough is built by the remote Host that owns the task: route through the
  // workspace's own services (remote session id and identity), not this window's Local Host.
  const services = useWorkspaceServices(
    annotations?.workspacePath ?? "",
    annotations?.remoteSessionId ?? null,
    annotations?.workspaceIdentity ?? null,
  );
  const [open, setOpen] = useRememberedDisclosure(
    annotations ? `walkthrough:${annotations.workspaceIdentity ?? annotations.workspacePath}:${annotations.taskId}:${turnId}` : null,
    false,
  );
  const target = annotations
    ? {
        taskId: annotations.taskId,
        workspacePath: annotations.workspacePath,
        ...(annotations.workspaceIdentity
          ? { workspaceIdentity: annotations.workspaceIdentity }
          : {}),
      }
    : null;
  const { walkthrough, error, loading, refresh } = useTaskWalkthrough(
    services.walkthroughService,
    target,
    "last-turn",
    turnId,
  );
  const title = useTaskQueryCacheStore((state) =>
    target ? state.taskMetaByEntityKey[buildTaskEntityKey(target)]?.title : undefined,
  );
  // A host of an earlier build has no walkthrough channel: show nothing rather than an error.
  if (!annotations || !services.walkthroughService) return null;
  if (!walkthrough && !error && !loading) return null;
  const unbacked = walkthrough ? unverifiedWalkthroughClaims(walkthrough) : [];
  const noEvidence = unbacked.filter((claim) => claim.verdict === "no-evidence").length;
  const contradicted = unbacked.length - noEvidence;
  const empty =
    walkthrough &&
    !walkthrough.changes &&
    walkthrough.commands.length === 0 &&
    walkthrough.claims.length === 0 &&
    walkthrough.screenshots.length === 0 &&
    walkthrough.toolCallCount === 0;
  if (empty && !open) return null;
  const contentId = `task-walkthrough-${turnId}`;
  return (
    <div className="min-w-0" data-testid="task-walkthrough-card">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={() => setOpen((value) => !value)}
        className={cn(quietRowClass, "flex-wrap")}
      >
        <ListChecksIcon className={quietRowIconClass} />
        <span className="shrink-0">Activity &amp; checks</span>
        <ChevronRightIcon
          aria-hidden
          className={cn(quietRowChevronClass, open && "rotate-90")}
        />
        <span className="flex min-w-0 items-center gap-1.5">
          {unbacked.length > 0 ? (
            <AlertCircleIcon className="size-3.5 shrink-0 text-[var(--color-warning)]" aria-hidden />
          ) : null}
          <span
            className={cn(
              "min-w-0 truncate text-ui-sm",
              unbacked.length > 0 && "text-[var(--color-warning)]",
            )}
            data-testid="task-walkthrough-summary"
          >
            {walkthrough
              ? walkthroughSummary(walkthrough)
              : error
                ? "Unavailable · view details"
                : "Reviewing activity…"}
          </span>
          {loading ? (
            <Loader2Icon className="size-3.5 shrink-0 animate-spin text-foreground-subtle" />
          ) : null}
          {noEvidence > 0 ? (
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1 text-ui-sm",
                walkthrough && (walkthrough.changes || walkthrough.commands.length > 0 || walkthrough.toolCallCount > 0)
                  ? "text-[var(--color-warning)]"
                  : "text-foreground-subtle",
              )}
              data-testid="task-walkthrough-no-evidence"
            >
              <span aria-hidden className="text-foreground-subtlest">·</span>
              {walkthrough && (walkthrough.changes || walkthrough.commands.length > 0 || walkthrough.toolCallCount > 0) ? (
                <AlertCircleIcon className="size-3.5 shrink-0" aria-hidden />
              ) : null}
              <span>{noEvidence === 1 ? "No check recorded" : `${noEvidence} checks not recorded`}</span>
            </span>
          ) : null}
        </span>
        {walkthrough
          ? checkChips(walkthrough).map((chip) => (
              <span
                key={chip.key}
                className={cn("shrink-0", chip.failed ? "text-destructive" : "text-foreground-subtlest")}
              >
                {chip.text}
              </span>
            ))
          : null}
        {contradicted > 0 ? (
          <span className="shrink-0 text-destructive">
            {CLAIM_VERDICT_LABELS.contradicted}
          </span>
        ) : null}
      </button>
      {open ? (
        <div
          id={contentId}
          className="my-2 ml-2 flex min-w-0 flex-col gap-3 border-l border-border pl-4"
        >
          {walkthrough ? (
            <TaskWalkthroughView
              walkthrough={walkthrough}
              workspacePath={annotations.workspacePath}
            />
          ) : null}
          {error ? (
            <p className="text-ui-sm text-destructive">Walkthrough unavailable: {error}</p>
          ) : null}
          <WalkthroughActions
            walkthrough={walkthrough}
            title={title?.trim() || "Task"}
            workspacePath={annotations.workspacePath}
            loading={loading}
            onRefresh={refresh}
          />
        </div>
      ) : null}
    </div>
  );
}
