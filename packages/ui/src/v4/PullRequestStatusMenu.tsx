// A header button for the branch's pull request (specs/pull-request-header-menu.md, row 2559): title, merge status and
// checks with failing checks first, plus Open, Create and Copy link. It reads GitHub once per open, never on an interval.
import { useCallback, useState } from "react";
import type { GitRepositorySummary } from "@orvlet/shared";
import { CheckCircle2Icon, CircleDashedIcon, CircleSlashIcon, GitPullRequestIcon, XCircleIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { toast } from "@/components/ui/toast.js";
import { CreatePullRequestDialog } from "@/GitPanePullRequest.js";
import {
  buildPullRequestPrefetchKey,
  sharedPullRequestPrefetchCache,
  usePullRequestHoverPrefetch,
} from "@/git-action-menu/pullRequestPrefetchCache.js";
import { useGitHubPullRequest } from "@/git-action-menu/useGitHubPullRequest.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { buildPullRequestMenuModel } from "@/v4/pullRequestMenuModel.js";

const CHECK_ICON = { pass: CheckCircle2Icon, fail: XCircleIcon, pending: CircleDashedIcon, skipping: CircleSlashIcon, cancel: CircleSlashIcon } as const;

export function PullRequestStatusMenu({
  workspacePath,
  workspaceIdentity,
  gitSummary,
  offlineMode: offlineModeOverride,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  gitSummary: GitRepositorySummary | null | undefined;
  offlineMode?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const platform = useOptionalPlatform();
  const { gitService } = useServices();
  const settings = useOptionalSettingsSnapshot();
  const offlineMode = offlineModeOverride ?? settings?.offlineMode === true;
  const branch = gitSummary?.isRepository && gitSummary.headRefType === "branch" ? gitSummary.branchName : null;
  const eligible = Boolean(branch);
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const prefetchKey = buildPullRequestPrefetchKey(workspaceKey, "branch");
  const { schedule, cancel } = usePullRequestHoverPrefetch(sharedPullRequestPrefetchCache, {
    offlineMode,
  });
  const pr = useGitHubPullRequest({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), open: open && eligible, poll: false });
  const triggerHoverPrefetch = useCallback(() => {
    if (!eligible || open || offlineMode) return;
    const request = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
    schedule(prefetchKey, async () => {
      const nextStatus = await gitService.getGitHubStatus(request);
      if (!nextStatus.ok || !nextStatus.value.repository || !nextStatus.value.method) {
        throw new Error(nextStatus.ok ? "GitHub is not configured." : nextStatus.error.message);
      }
      const nextPr = await gitService.getPullRequest(request);
      if (!nextPr.ok) throw new Error(nextPr.error.message);
      let nextChecks: Awaited<ReturnType<typeof gitService.getPullRequestChecks>> | null = null;
      if (nextPr.value) {
        nextChecks = await gitService.getPullRequestChecks({ ...request, number: nextPr.value.number });
      }
      return {
        status: nextStatus.value,
        pullRequest: nextPr.value,
        checks: nextChecks?.ok ? nextChecks.value : [],
        fetchedAt: Date.now(),
      };
    });
  }, [eligible, gitService, offlineMode, open, prefetchKey, schedule, workspaceIdentity, workspacePath]);
  const cancelHoverPrefetch = useCallback(() => {
    cancel(prefetchKey);
  }, [cancel, prefetchKey]);
  if (!eligible) return null;
  const model = pr.pullRequest ? buildPullRequestMenuModel(pr.pullRequest, pr.checks) : null;
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 gap-1 px-1.5 text-ui-sm text-foreground-subtle hover:text-foreground"
            data-testid="pull-request-status-button"
            aria-label="Pull request status"
            onMouseEnter={triggerHoverPrefetch}
            onMouseLeave={cancelHoverPrefetch}
            onFocus={triggerHoverPrefetch}
            onBlur={cancelHoverPrefetch}
          >
            <GitPullRequestIcon className="size-3.5" aria-hidden="true" />
            {pr.pullRequest ? `#${pr.pullRequest.number}` : "Pull request"}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-80 p-3" data-testid="pull-request-status-menu">
          {pr.loading && !model ? <div className="text-ui-sm text-foreground-subtle">Loading…</div> : null}
          {pr.error && !model ? <div className="text-ui-sm text-foreground-subtle" data-testid="pull-request-status-error">{pr.error.message}</div> : null}
          {model && pr.pullRequest ? (
            <div className="flex flex-col gap-2">
              <div className="text-ui-base font-medium" data-testid="pull-request-status-title">{model.title}</div>
              <div className="text-ui-sm text-foreground-subtle" data-testid="pull-request-status-line">{model.statusLine}</div>
              <ul className="flex flex-col gap-1" data-testid="pull-request-status-checks">
                {model.checks.map((check) => {
                  const Icon = CHECK_ICON[check.state];
                  return (
                    <li key={check.name} className="flex items-center gap-1.5 text-ui-sm" data-check-state={check.state}>
                      <Icon className="size-3.5 shrink-0" />
                      <span className="truncate">{check.name}</span>
                    </li>
                  );
                })}
                {model.checks.length === 0 ? <li className="text-ui-sm text-foreground-subtle">No checks reported.</li> : null}
              </ul>
              <div className="flex gap-1">
                <Button type="button" size="sm" variant="outline" data-testid="pull-request-open" onClick={() => void platform?.openExternal(pr.pullRequest!.url)}>
                  Open
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="pull-request-copy-link"
                  onClick={() => {
                    void navigator.clipboard.writeText(pr.pullRequest!.url).then(() => toast("Pull request link copied."));
                  }}
                >
                  Copy link
                </Button>
              </div>
            </div>
          ) : null}
          {!model && !pr.loading && !pr.error ? (
            <div className="flex flex-col gap-2">
              <div className="text-ui-sm text-foreground-subtle">No pull request for this branch yet.</div>
              <Button type="button" size="sm" variant="outline" data-testid="pull-request-create" onClick={() => { setOpen(false); setCreateOpen(true); }}>
                Create pull request…
              </Button>
            </div>
          ) : null}
        </PopoverContent>
      </Popover>
      <CreatePullRequestDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        workspacePath={workspacePath}
        {...(workspaceIdentity ? { workspaceIdentity } : {})}
        branchName={branch}
        onCreated={() => void pr.refresh()}
      />
    </>
  );
}
