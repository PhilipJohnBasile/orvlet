import { useCallback, useEffect, useRef, useState } from "react";
import type { IGitService } from "@orvlet/services";
import type {
  GitHubPullRequest,
  GitHubPullRequestReviewInboxItem,
  GitHubPullRequestReviewInboxFilter,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  buildPullRequestPrefetchKey,
  sharedPullRequestPrefetchCache,
  usePullRequestHoverPrefetch,
} from "@/git-action-menu/pullRequestPrefetchCache.js";
import { prefetchPullRequestSummaryBundle } from "@/git-action-menu/pullRequestOptimisticHelpers.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { requestProjectAuthoring } from "@/project-authoring/projectAuthoringRequests.js";
import { CheckoutPullRequestDialog } from "@/project-authoring/CheckoutPullRequestDialog.js";
import {
  buildPullRequestStacks,
  isReviewInboxItem,
  relatedStackPullRequests,
  type PullRequestListItem,
} from "./githubReviewInboxProjection.js";
import { CloseSelectBox, closeDragProps, GitPullRequestCloseTray } from "./GitPullRequestCloseTray.js";
import { GitPullRequestStackMergeDialog } from "./GitPullRequestStackMergeDialog.js";
import { useStackMerge } from "./useStackMerge.js";
import { LayoutButton, SelectionButton } from "./GitPullRequestControls.js";
import { ReviewFilesPanel } from "./GitPullRequestReviewFilesPanel.js";
import { usePullRequestReviewFiles } from "./usePullRequestReviewFiles.js";
import { INBOX_FILTERS, STATES, type PullRequestLayout, type PullRequestListMode, type PullRequestState } from "./gitPullRequestsPaneOptions.js";
import { useGitWorkbenchResource } from "./useGitWorkbenchResource.js";

/** Project pull requests and the viewer's review inbox (specs/github.md and specs/github-review-inbox.md). */
export function GitPullRequestsPane({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
}) {
  const [mode, setMode] = useState<PullRequestListMode>("repository");
  const [state, setState] = useState<PullRequestState>("open");
  const [inboxFilter, setInboxFilter] =
    useState<GitHubPullRequestReviewInboxFilter>("review-requested");
  const [layout, setLayout] = useState<PullRequestLayout>("list");
  const [checkout, setCheckout] = useState<number | null>(null);
  const stackMergeState = useStackMerge(workspacePath, workspaceIdentity);
  const [closeSelection, setCloseSelection] = useState<number[]>([]);
  const settings = useOptionalSettingsSnapshot();
  const offlineMode = settings?.offlineMode === true;
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const hoverPrefetch = usePullRequestHoverPrefetch(sharedPullRequestPrefetchCache, {
    offlineMode,
  });
  const selection = mode === "repository" ? `repository:${state}` : `inbox:${inboxFilter}`;
  const load = useCallback(
    async (
      gitService: IGitService,
      path: string,
      identity?: string,
    ): Promise<PullRequestListItem[]> => {
      if (mode === "inbox") {
        const result = await gitService.listPullRequestReviewInbox({
          workspacePath: path,
          ...(identity ? { workspaceIdentity: identity } : {}),
          filter: inboxFilter,
        });
        if (!result.ok) throw new Error(result.error.message);
        return result.value;
      }
      const result = await gitService.listPullRequests({
        workspacePath: path,
        ...(identity ? { workspaceIdentity: identity } : {}),
        state,
      });
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    },
    [inboxFilter, mode, state],
  );
  const list = useGitWorkbenchResource<PullRequestListItem[]>(
    workspacePath,
    load,
    workspaceIdentity,
  );
  const { refresh } = list;
  const {
    expandedFiles,
    reviewFiles,
    pendingViewed,
    viewedErrors,
    toggleReviewFiles,
    setFileViewed,
  } = usePullRequestReviewFiles({
    gitService: list.gitService,
    workspacePath,
    workspaceIdentity,
    resetToken: list.data,
  });
  const previousOwner = useRef({ workspacePath, workspaceIdentity, gitService: list.gitService });
  const previousSelection = useRef(selection);

  // The resource hook loads on owner changes. Reload only for a filter/mode change in that same owner,
  // so opening the view does not issue two identical GitHub reads.
  useEffect(() => {
    const sameOwner =
      previousOwner.current.workspacePath === workspacePath &&
      previousOwner.current.workspaceIdentity === workspaceIdentity &&
      previousOwner.current.gitService === list.gitService;
    const selectionChanged = previousSelection.current !== selection;
    previousOwner.current = { workspacePath, workspaceIdentity, gitService: list.gitService };
    previousSelection.current = selection;
    if (sameOwner && selectionChanged) void refresh();
  }, [list.gitService, refresh, selection, workspaceIdentity, workspacePath]);

  const prefetchPullRequestRow = useCallback(
    (pr: PullRequestListItem) => {
      if (offlineMode) return;
      const key = buildPullRequestPrefetchKey(workspaceKey, pr.number);
      hoverPrefetch.schedule(key, () =>
        prefetchPullRequestSummaryBundle({
          gitService: list.gitService,
          workspacePath,
          workspaceIdentity,
          number: pr.number,
          pullRequest: pr,
          includeReviewFiles: mode === "inbox",
        }),
      );
    },
    [hoverPrefetch, list.gitService, mode, offlineMode, workspaceIdentity, workspaceKey, workspacePath],
  );

  const inboxItems = (list.data ?? []).filter(isReviewInboxItem);
  const repositoryItems = (list.data ?? []).filter(
    (item): item is GitHubPullRequest => !isReviewInboxItem(item),
  );
  const stackProjection = buildPullRequestStacks(inboxItems);
  const closable = (pr: PullRequestListItem) => mode === "repository" && pr.state === "open";
  const rows = (items: readonly PullRequestListItem[], depth = 0, stack?: readonly GitHubPullRequestReviewInboxItem[]) => (
    <ul
      aria-label={mode === "inbox" ? "Review inbox pull requests" : "Pull request list"}
      className="rounded-lg border border-border"
    >
      {items.map((pr, itemIndex) => {
        const fileState = reviewFiles[pr.number];
        const files = fileState?.files ?? null;
        const viewedCount = files?.filter((file) => file.viewedState === "VIEWED").length ?? 0;
        const fileButtonLabel = fileState?.loading
          ? "Reading changed files…"
          : files
            ? `Changed files · ${viewedCount} of ${files.length} viewed`
            : "Changed files";
        const prefetchKey = buildPullRequestPrefetchKey(workspaceKey, pr.number);
        return (
          <li
            key={pr.number}
            data-pull-request={pr.number}
            data-stack-depth={depth}
            className="border-b border-border last:border-b-0"
            onMouseEnter={() => prefetchPullRequestRow(pr)}
            onMouseLeave={() => hoverPrefetch.cancel(prefetchKey)}
            onFocus={() => prefetchPullRequestRow(pr)}
            onBlur={() => hoverPrefetch.cancel(prefetchKey)}
            {...(closable(pr) ? closeDragProps(pr.number) : {})}
          >
            <div className="flex items-center gap-3 px-3 py-2">
              {closable(pr) ? <CloseSelectBox number={pr.number} selection={closeSelection} onChange={setCloseSelection} /> : null}
              <span className="w-12 shrink-0 font-mono text-foreground-subtle">#{pr.number}</span>
              <span className="min-w-0 flex-1">
                <a
                  href={pr.url}
                  target="_blank"
                  rel="noreferrer"
                  className="block truncate hover:underline"
                >
                  {pr.title}
                </a>
                <span className="block truncate text-ui-caption text-foreground-subtle">
                  {pr.author ? `${pr.author} · ` : ""}
                  {pr.headRefName} → {pr.baseRefName}
                  {pr.isDraft ? " · draft" : ""}
                  {pr.reviewDecision
                    ? ` · ${pr.reviewDecision.toLowerCase().replace(/_/gu, " ")}`
                    : ""}
                  {pr.updatedAt ? ` · updated ${new Date(pr.updatedAt).toLocaleDateString()}` : ""}
                </span>
              </span>
              <span className="shrink-0 text-ui-caption">{pr.state}</span>
              {mode === "inbox" ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={fileState?.loading}
                  aria-label={`${expandedFiles[pr.number] ? "Hide" : "Show"} changed files for pull request #${pr.number}`}
                  aria-expanded={expandedFiles[pr.number] === true}
                  data-review-files-toggle={pr.number}
                  onClick={() => void toggleReviewFiles(pr.number)}
                >
                  {fileButtonLabel}
                </Button>
              ) : null}
              {pr.state === "open" ? (
                <Button
                  size="sm"
                  variant="outline"
                  data-review-guide-button={pr.number}
                  onClick={() => requestProjectAuthoring({ kind: "review-guide", number: pr.number, target: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) } })}
                >
                  Guide…
                </Button>
              ) : null}
              {pr.state === "open" && stack ? (
                <Button
                  size="sm"
                  variant="outline"
                  data-stack-merge-button={pr.number}
                  onClick={() => void stackMergeState.open(stack, itemIndex)}
                >
                  Merge stack to here…
                </Button>
              ) : null}
              {pr.state === "open" ? (
                <Button size="sm" variant="outline" onClick={() => setCheckout(pr.number)}>
                  Check out…
                </Button>
              ) : null}
            </div>
            {mode === "inbox" && expandedFiles[pr.number] ? (
              <ReviewFilesPanel
                pr={pr}
                fileState={fileState}
                related={relatedStackPullRequests(stackProjection, pr as GitHubPullRequestReviewInboxItem)}
                viewedError={viewedErrors[pr.number] ?? ""}
                pendingViewed={pendingViewed}
                onSetViewed={(path, viewed) => void setFileViewed(pr.number, path, viewed)}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );

  return (
    <section
      aria-label="Pull requests"
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-background p-4 text-ui-base text-foreground"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-ui-lg font-medium">Pull requests</h2>
        <Button variant="outline" size="sm" disabled={list.loading} onClick={() => void refresh()}>
          Refresh
        </Button>
      </div>
      <div role="tablist" aria-label="Pull request list mode" className="flex gap-1">
        <SelectionButton
          label="Repository"
          selected={mode === "repository"}
          onSelect={() => setMode("repository")}
        />
        <SelectionButton
          label="Review inbox"
          selected={mode === "inbox"}
          onSelect={() => setMode("inbox")}
        />
      </div>
      {mode === "repository" ? (
        <div role="tablist" aria-label="Pull request state" className="flex gap-1">
          {STATES.map((entry) => (
            <SelectionButton
              key={entry.id}
              label={entry.label}
              selected={state === entry.id}
              onSelect={() => setState(entry.id)}
            />
          ))}
        </div>
      ) : (
        <>
          <div role="tablist" aria-label="Review inbox filter" className="flex gap-1">
            {INBOX_FILTERS.map((entry) => (
              <SelectionButton
                key={entry.id}
                label={entry.label}
                selected={inboxFilter === entry.id}
                onSelect={() => setInboxFilter(entry.id)}
              />
            ))}
          </div>
          <div className="flex items-center justify-between gap-3">
            <p className="text-ui-caption">GitHub inbox. It changes nothing except the viewed marks you set on files.</p>
            <div role="group" aria-label="Pull request layout" className="flex gap-1">
              <LayoutButton
                label="List view"
                selected={layout === "list"}
                onSelect={() => setLayout("list")}
              />
              <LayoutButton
                label="Stacked view"
                selected={layout === "stacked"}
                onSelect={() => setLayout("stacked")}
              />
            </div>
          </div>
          {layout === "stacked" ? (
            <p className="text-ui-caption">Stacks follow PR base and head branches.</p>
          ) : null}
        </>
      )}
      {mode === "repository" ? <p className="text-ui-caption">GitHub data. It changes nothing until you close selected pull requests.</p> : null}
      {mode === "repository" && state !== "merged" && state !== "closed" ? (
        <GitPullRequestCloseTray
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          selected={closeSelection}
          onSelect={setCloseSelection}
          onClosed={() => void refresh()}
        />
      ) : null}
      {list.loading ? <p role="status">Reading pull requests…</p> : null}
      {list.error ? (
        <p role="alert" className="break-words text-danger">
          {list.error}
        </p>
      ) : null}
      {mode === "repository" && list.data && repositoryItems.length === 0 && !list.loading ? (
        <p>No {state === "all" ? "" : `${state} `}pull requests.</p>
      ) : null}
      {mode === "inbox" && list.data && inboxItems.length === 0 && !list.loading ? (
        <p>
          No pull requests for{" "}
          {INBOX_FILTERS.find((entry) => entry.id === inboxFilter)?.label.toLowerCase()}.
        </p>
      ) : null}
      {mode === "repository" && repositoryItems.length > 0 ? rows(repositoryItems) : null}
      {mode === "inbox" && inboxItems.length > 0 && layout === "list" ? rows(inboxItems) : null}
      {mode === "inbox" && inboxItems.length > 0 && layout === "stacked" ? (
        <ul aria-label="Pull request stacks" className="space-y-3">
          {stackProjection.stacks.map((stack) => (
            <li key={stack.root.number} data-pull-request-stack={stack.root.number}>
              <h3 className="mb-1 text-ui-sm font-medium">Stacked from #{stack.root.number}</h3>
              {rows(stack.pullRequests, 0, stack.pullRequests)}
            </li>
          ))}
          {stackProjection.unstacked.length > 0 ? (
            <li data-unstacked-pull-requests="true">
              {stackProjection.stacks.length > 0 ? (
                <h3 className="mb-1 text-ui-sm font-medium">Other pull requests</h3>
              ) : null}
              {rows(stackProjection.unstacked)}
            </li>
          ) : null}
        </ul>
      ) : null}
      <GitPullRequestStackMergeDialog {...stackMergeState.dialogProps} onConfirm={() => void stackMergeState.confirm(refresh)} />
      {checkout !== null ? (
        <CheckoutPullRequestDialog
          target={{ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }}
          initialPullRequest={String(checkout)}
          onClose={() => setCheckout(null)}
        />
      ) : null}
    </section>
  );
}
