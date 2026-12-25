// Changes and Servers section bodies of the Session info pane (specs/session-info-panel.md).
import { ExternalLinkIcon, GitPullRequestIcon, SquareIcon } from "lucide-react";
import type { EnvironmentRunSnapshot } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { StatusDot } from "@/settings/StatusDot.js";
import type { TaskContextQuery } from "@/task-context/useTaskContextQueries.js";
import type { TaskContextChangeTotals } from "@/task-context/taskContextModel.js";
import { SmallButton } from "./sessionInfoControls.js";
import { formatTokenCount } from "./sessionInfoModel.js";
import type { SessionInfoStopState } from "./useSessionInfoCommands.js";

export function ChangesSummary({ changes }: { changes: TaskContextQuery<TaskContextChangeTotals> }) {
  if (changes.status !== "ready" || changes.value.fileCount === 0) return null;
  return (
    <span>
      <span className="text-diff-added">+{formatTokenCount(changes.value.added)}</span>{" "}
      <span className="text-diff-removed">−{formatTokenCount(changes.value.removed)}</span>
    </span>
  );
}

export function SessionInfoChangesBody({
  changes,
  isRepository,
  onOpenReviewTab,
  onCreatePullRequest,
}: {
  changes: TaskContextQuery<TaskContextChangeTotals>;
  isRepository: boolean;
  onOpenReviewTab?: () => void;
  onCreatePullRequest: () => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      {changes.status === "ready" ? (
        changes.value.fileCount === 0 ? (
          <p className="text-ui-sm text-foreground-subtle">This task has not changed any files.</p>
        ) : (
          <p className="text-ui-sm text-foreground" data-testid="session-info-changes">
            <span className="font-mono tabular-nums text-diff-added">+{formatTokenCount(changes.value.added)}</span>{" "}
            <span className="font-mono tabular-nums text-diff-removed">−{formatTokenCount(changes.value.removed)}</span>{" "}
            <span className="text-foreground-subtle">
              in {changes.value.fileCount} {changes.value.fileCount === 1 ? "file" : "files"}
            </span>
          </p>
        )
      ) : (
        <p className="text-ui-sm text-foreground-subtle">
          {changes.status === "loading" ? "Loading…" : changes.status === "error" ? "Could not read the changes." : "Changes are unavailable here."}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {onOpenReviewTab ? (
          <Button type="button" variant="outline" size="sm" data-testid="session-info-review" onClick={onOpenReviewTab}>
            Review
          </Button>
        ) : null}
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="session-info-create-pr"
          disabled={!isRepository}
          title={isRepository ? undefined : "This project is not a Git repository"}
          onClick={onCreatePullRequest}
        >
          <GitPullRequestIcon aria-hidden="true" />
          Create PR
        </Button>
      </div>
    </div>
  );
}

export function SessionInfoServersBody({
  remote,
  runs,
  stopState,
  onOpenUrl,
  onStop,
}: {
  remote: boolean;
  runs: readonly EnvironmentRunSnapshot[];
  stopState: SessionInfoStopState;
  onOpenUrl: (url: string) => void;
  onStop: (runId: string, name: string) => void;
}) {
  if (remote) return <p className="text-ui-sm text-foreground-subtle">Servers are listed for local projects.</p>;
  if (runs.length === 0) return <p className="text-ui-sm text-foreground-subtle">No servers running for this project.</p>;
  return (
    <ul className="flex flex-col" data-testid="session-info-servers">
      {runs.map((run) => {
        const state = stopState[`server:${run.runId}`];
        const url = run.url;
        return (
          <li key={run.runId} className="flex min-h-7 min-w-0 items-center gap-2 text-ui-sm">
            <StatusDot tone="green" />
            <span className="min-w-0 flex-1 truncate text-foreground">{run.name}</span>
            {url ? (
              <SmallButton label={`Open ${url}`} onClick={() => onOpenUrl(url)}>
                <ExternalLinkIcon />
              </SmallButton>
            ) : null}
            <SmallButton label={`Stop ${run.name}`} disabled={state?.pending} onClick={() => onStop(run.runId, run.name)}>
              <SquareIcon />
            </SmallButton>
          </li>
        );
      })}
    </ul>
  );
}
