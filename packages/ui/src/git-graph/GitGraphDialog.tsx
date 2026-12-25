import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GitCommitGraphCommit, GitCommitGraphFilter } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { GitGraphPane } from "@/git-graph/GitGraphPane.js";
import { GitGraphViews, GIT_GRAPH_VIEWS, type GitGraphView } from "@/git-graph/GitGraphViews.js";
import type { GitWorkbenchView } from "@/git-graph/gitWorkbenchRequests.js";
import { GitGraphFilterBar } from "@/git-graph/GitGraphFilterBar.js";
import type { GitGraphTagOperations } from "@/git-graph/GitTagActions.js";
import { useServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";
import { AlertCircleIcon, LoaderIcon, XIcon } from "lucide-react";

interface GitGraphDialogProps {
  open: boolean;
  workspacePath: string;
  workspaceIdentity?: string;
  onOpenChange: (nextOpen: boolean) => void;
  /** Opens with HEAD's commit expanded and the Create tag form open (specs/git-tags.md). */
  createTagAtHead?: boolean;
  /** The view a request opened the workbench at (specs/git-cli-open.md). */
  initialView?: GitWorkbenchView;
}

/** The dialog view (and Revision/Blame target) a workbench request opens on. */
export function gitGraphDialogViewOf(initial: GitWorkbenchView | undefined): {
  view: GitGraphView;
  revisionTarget?: string;
  blamePath?: string;
} {
  switch (initial?.kind) {
    case "commit":
      return { view: "revision", revisionTarget: initial.commit };
    case "compare":
      return { view: "revision", revisionTarget: `${initial.from}..${initial.to}` };
    case "blame":
      return { view: "blame", blamePath: initial.path };
    case "conflicts":
      return { view: "conflicts" };
    // Tool panes open as they would from the view bar; none runs anything on open.
    case "stashes":
    case "reflog":
    case "undo":
    case "rebase":
    case "pull-requests":
    case "branch-stacks":
      return { view: initial.kind };
    default:
      return { view: "graph" };
  }
}

const GIT_GRAPH_PAGE_SIZE = 50;

export function GitGraphDialog({
  open,
  workspacePath,
  workspaceIdentity,
  onOpenChange,
  createTagAtHead = false,
  initialView,
}: GitGraphDialogProps) {
  const { gitService } = useServices();
  const { intl } = useOrvletIntl();
  const [loading, setLoading] = useState(false);
  const [initial] = useState(() => gitGraphDialogViewOf(initialView));
  const [view, setView] = useState<GitGraphView>(initial.view);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [commits, setCommits] = useState<GitCommitGraphCommit[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [selectedCommitHash, setSelectedCommitHash] = useState<string | null>(null);
  const [filter, setFilter] = useState<GitCommitGraphFilter | undefined>(undefined);
  /** The commit a commit action (rebase, cherry-pick, pick hunks) was started from. */
  const [actionCommit, setActionCommit] = useState<string | null>(null);
  /** HEAD's commit while the "Create Tag at HEAD" form is requested. */
  const [createTagAtCommit, setCreateTagAtCommit] = useState<string | null>(null);
  const loadingMoreRef = useRef(false);
  const requestRef = useRef(0);

  const resetGraphState = useCallback(() => {
    setLoading(false);
    setLoadingMore(false);
    setRefreshing(false);
    loadingMoreRef.current = false;
    setErrorMessage(null);
    setView("graph");
    setFilter(undefined);
    setActionCommit(null);
  }, []);

  const readPage = useCallback(
    async (skip: number) =>
      await gitService.getCommitGraph({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        maxCount: GIT_GRAPH_PAGE_SIZE,
        skip,
        ...(filter ? { filter } : {}),
      }),
    [filter, gitService, workspaceIdentity, workspacePath],
  );

  const loadInitialCommits = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    setLoadingMore(false);
    setRefreshing(false);
    loadingMoreRef.current = false;
    setErrorMessage(null);
    setCommits([]);
    setHasMore(false);
    setSelectedCommitHash(null);

    try {
      const result = await readPage(0);
      if (request !== requestRef.current) return;
      setCommits(result.commits);
      setHasMore(result.hasMore);
      setSelectedCommitHash(result.commits[0]?.hash ?? null);
    } catch (error: unknown) {
      if (request !== requestRef.current) return;
      const message = getErrorMessage(error);
      logger.warn("[GitGraphDialog] to read Git Graph failed", { error: message });
      setErrorMessage(
        intl.formatMessage({ id: "gitGraph.error.requestFailed" }, { error: message }),
      );
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [intl, readPage]);

  useEffect(() => {
    if (!open) {
      return;
    }

    void loadInitialCommits();
  }, [loadInitialCommits, open]);

  const loadCommitChanges = useCallback(
    (commitHash: string) => gitService.getRevisionReviewDiff({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), target: commitHash }),
    [gitService, workspaceIdentity, workspacePath],
  );

  useEffect(() => {
    if (!open || !createTagAtHead) {
      setCreateTagAtCommit(null);
      return;
    }
    let current = true;
    gitService.getHeadCommit({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }).then(
      (head) => {
        if (current) setCreateTagAtCommit(head.commitId);
      },
      (error: unknown) => {
        if (current) toast(`Could not read HEAD: ${getErrorMessage(error)}`);
      },
    );
    return () => {
      current = false;
    };
  }, [createTagAtHead, gitService, open, workspaceIdentity, workspacePath]);

  const refreshCommits = useCallback(async () => {
    if (loading || loadingMore || refreshing) {
      return;
    }
    const request = ++requestRef.current;
    setRefreshing(true);
    setErrorMessage(null);

    try {
      const result = await readPage(0);
      if (request !== requestRef.current) return;
      setCommits(result.commits);
      setHasMore(result.hasMore);
      setSelectedCommitHash(result.commits[0]?.hash ?? null);
    } catch (error: unknown) {
      const message = getErrorMessage(error);
      logger.warn("[GitGraphDialog] refresh Git Graph failed", { error: message });
      toast(intl.formatMessage({ id: "gitGraph.refreshFailed" }, { error: message }));
    } finally {
      setRefreshing(false);
    }
  }, [intl, loading, loadingMore, readPage, refreshing]);

  const loadMoreCommits = useCallback(async () => {
    if (loading || loadingMore || refreshing || loadingMoreRef.current || !hasMore) {
      return;
    }
    const request = requestRef.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setErrorMessage(null);

    try {
      const result = await readPage(commits.length);
      if (request !== requestRef.current) return;
      setCommits((currentCommits) => [...currentCommits, ...result.commits]);
      setHasMore(result.hasMore);
    } catch (error: unknown) {
      const message = getErrorMessage(error);
      logger.warn("[GitGraphDialog] Read more Git Graph failed", {
        loadedCommitCount: commits.length,
        error: message,
      });
      setErrorMessage(
        intl.formatMessage({ id: "gitGraph.error.requestFailed" }, { error: message }),
      );
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [commits.length, hasMore, intl, loading, loadingMore, readPage, refreshing]);

  /** After a tag write: re-read the loaded pages so refs show the new state; the selection stays. */
  const reloadAfterTagChange = useCallback(async () => {
    const request = ++requestRef.current;
    try {
      const result = await gitService.getCommitGraph({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        maxCount: Math.max(GIT_GRAPH_PAGE_SIZE, commits.length),
        skip: 0,
        ...(filter ? { filter } : {}),
      });
      if (request !== requestRef.current) return;
      setCommits(result.commits);
      setHasMore(result.hasMore);
    } catch (error: unknown) {
      toast(intl.formatMessage({ id: "gitGraph.refreshFailed" }, { error: getErrorMessage(error) }));
    }
  }, [commits.length, filter, gitService, intl, workspaceIdentity, workspacePath]);
  const reloadRef = useRef(reloadAfterTagChange);
  useEffect(() => {
    reloadRef.current = reloadAfterTagChange;
  }, [reloadAfterTagChange]);

  const tagOperations = useMemo<GitGraphTagOperations>(
    () => ({
      create: async (input) => await gitService.createTag({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), ...input }),
      remove: async (name) => await gitService.deleteTag({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), name }),
      push: async (name, remote) => await gitService.pushTag({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), name, remote }),
      listRemotes: async () => (await gitService.listTagRemotes({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })).remotes,
      changed: () => {
        setCreateTagAtCommit(null);
        void reloadRef.current();
      },
    }),
    [gitService, workspaceIdentity, workspacePath],
  );

  const startCommitAction = useCallback((next: GitGraphView, hash: string) => {
    setActionCommit(hash);
    setView(next);
  }, []);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          resetGraphState();
        }
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex h-[min(84vh,780px)] max-w-5xl flex-col gap-0 overflow-hidden rounded-2xl p-0"
      >
        <DialogHeader className="sr-only">
          <DialogTitle>{intl.formatMessage({ id: "gitGraph.title" })}</DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "gitGraph.dialogDescription" })}
          </DialogDescription>
        </DialogHeader>
        <DialogClose asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={intl.formatMessage({ id: "common.close" })}
            className="absolute right-2 top-2 z-30 bg-background/80 text-foreground-subtle hover:bg-hover hover:text-foreground [app-region:no-drag]"
          >
            <XIcon className="size-3.5" />
          </Button>
        </DialogClose>
        <nav
          aria-label="Repository history views"
          className="flex shrink-0 flex-wrap gap-1 border-b border-border px-3 py-2 pr-12"
        >
          {GIT_GRAPH_VIEWS.map((entry) => (
            <Button
              key={entry.id}
              size="sm"
              variant={view === entry.id ? "secondary" : "ghost"}
              aria-pressed={view === entry.id}
              onClick={() => setView(entry.id)}
            >
              {entry.label}
            </Button>
          ))}
        </nav>
        {view !== "graph" ? (
          <GitGraphViews
            view={view}
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            actionCommit={actionCommit}
            {...(initial.revisionTarget ? { revisionTarget: initial.revisionTarget } : {})}
            {...(initial.blamePath ? { blamePath: initial.blamePath } : {})}
          />
        ) : (
          <>
            <GitGraphFilterBar
              workspacePath={workspacePath}
              workspaceIdentity={workspaceIdentity}
              active={Boolean(filter)}
              onApply={(next) => setFilter(next)}
            />
            {loading ? (
              <div className="flex h-full items-center justify-center bg-background text-foreground-subtle">
                <LoaderIcon className="size-5 animate-spin" />
              </div>
            ) : errorMessage ? (
              <div className="flex h-full items-center justify-center bg-background p-6">
                <div className="max-w-md rounded-xl border border-border bg-card p-4 text-ui-base text-foreground">
                  <div className="flex items-start gap-3">
                    <AlertCircleIcon className="mt-0.5 size-4 shrink-0 text-warning" />
                    <p className="break-words text-foreground-subtle">{errorMessage}</p>
                  </div>
                </div>
              </div>
            ) : filter && commits.length === 0 ? (
              <p className="p-6 text-center text-ui-base text-foreground-subtle">
                No commits match these filters.
              </p>
            ) : (
              <GitGraphPane
                commits={commits}
                hasMore={hasMore}
                loadingMore={loadingMore}
                refreshing={refreshing}
                selectedCommitHash={selectedCommitHash}
                onSelectCommit={setSelectedCommitHash}
                onLoadMore={loadMoreCommits}
                onRefresh={refreshCommits}
                onCommitAction={startCommitAction}
                loadCommitChanges={loadCommitChanges}
                tagOperations={tagOperations}
                createTagAtCommit={createTagAtCommit}
              />
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
