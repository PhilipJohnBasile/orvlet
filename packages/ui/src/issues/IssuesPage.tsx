// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Unified Multi-Tracker Issues Hub page (specs/unified-issues-hub.md & specs/saved-filter-views.md):
// filterable by tracker, scope, state, labels, assignee, search query, sort, and saved named views;
// shows fork+upstream visibility, cursor pagination, optional issue creation, and detail panel.
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  canonicalIssueKey,
  issueCursorKey,
  type IssueDetail,
  type IssueLinkedPullRequest,
  type IssueLinkedThread,
  type IssueListResult,
  type IssueProjectDescriptor,
  type IssueSummary,
  type IssueTrackerKind,
} from "@orvlet/shared/unified-issues";
import {
  DEFAULT_ISSUE_FILTER_STATE,
  type IssueFilterState,
} from "@orvlet/shared/saved-views";
import type { IIssueService } from "@orvlet/services";
import { CircleDotIcon, LockIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Empty } from "@/components/ui/empty.js";
import type { SavedViewsStorageLike } from "@/saved-views/index.js";
import { IssueCreateForm } from "./IssueCreateForm.js";
import { IssueDetailPanel } from "./IssueDetailPanel.js";
import { IssueLinkPreview } from "./IssueLinkPreview.js";
import { IssueProjectBindingsPanel } from "./IssueProjectBindingsPanel.js";
import { IssuesFiltersBar } from "./IssuesFiltersBar.js";
import {
  IssueStateIndicator,
  issueScopeRoleLabel,
  issueTrackerLabel,
} from "./issuePresentation.js";

export interface IssuesPageProps {
  issueService: IIssueService;
  projects: readonly IssueProjectDescriptor[];
  activeThread?: {
    taskId: string;
    taskTitle?: string;
    workspacePath: string;
    workspaceIdentity?: string;
  } | null;
  onSelectPullRequest?: (pr: IssueLinkedPullRequest) => void;
  onOpenThread?: (thread: IssueLinkedThread) => void;
  savedViewsStorage?: SavedViewsStorageLike | null;
  onDeleteSavedView?: () => void;
}

export function IssuesPage({
  issueService,
  projects,
  activeThread = null,
  onSelectPullRequest,
  onOpenThread,
  savedViewsStorage,
  onDeleteSavedView,
}: IssuesPageProps) {
  const [filters, setFilters] = useState<IssueFilterState>(DEFAULT_ISSUE_FILTER_STATE);
  const [listResult, setListResult] = useState<IssueListResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedSummary, setSelectedSummary] = useState<IssueSummary | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<IssueDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [bindingsOpen, setBindingsOpen] = useState(false);

  const listQueryArgs = useMemo(
    () => ({
      projects: [...projects],
      state: filters.state,
      sort: filters.sort,
      ...(filters.tracker !== "all" ? { tracker: filters.tracker } : {}),
      ...(filters.query.trim() ? { query: filters.query.trim() } : {}),
      ...(filters.labels.length > 0 ? { labels: filters.labels } : {}),
      ...(filters.assignee.trim() ? { assignee: filters.assignee.trim() } : {}),
    }),
    [projects, filters],
  );

  const loadList = useCallback(async () => {
    setLoading(true);
    setListError(null);
    try {
      const next = await issueService.list(listQueryArgs);
      setListResult(next);
    } catch (err) {
      setListError(err instanceof Error ? err.message : "Could not load issues.");
    } finally {
      setLoading(false);
    }
  }, [issueService, listQueryArgs]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const loadDetail = useCallback(
    async (summary: IssueSummary) => {
      setSelectedSummary(summary);
      setLoadingDetail(true);
      setDetailError(null);
      try {
        const project = projects.find((item) => item.projectId === summary.projectId);
        const detail = await issueService.detail(
          {
            projectId: summary.projectId,
            tracker: summary.tracker,
            host: summary.host,
            scope: summary.scope,
            key: summary.key,
          },
          project,
        );
        setSelectedDetail(detail);
      } catch (err) {
        setSelectedDetail(null);
        setDetailError(err instanceof Error ? err.message : "Could not load issue details.");
      } finally {
        setLoadingDetail(false);
      }
    },
    [issueService, projects],
  );

  const handleLoadMore = async () => {
    if (!listResult || loadingMore || Object.keys(listResult.nextCursors).length === 0) return;
    setLoadingMore(true);
    try {
      const page = await issueService.list({
        ...listQueryArgs,
        cursors: listResult.nextCursors,
      });
      setListResult((prev) => {
        if (!prev) return page;
        const seen = new Set(prev.entries.map((entry) => canonicalIssueKey(entry)));
        const merged = [...prev.entries];
        for (const entry of page.entries) {
          const key = canonicalIssueKey(entry);
          if (!seen.has(key)) {
            seen.add(key);
            merged.push(entry);
          }
        }
        return { ...page, entries: merged };
      });
    } finally {
      setLoadingMore(false);
    }
  };

  const writableScopes = useMemo(
    () => (listResult?.scopes ?? []).filter((scope) => scope.writable),
    [listResult],
  );
  const availableTrackers = useMemo(() => {
    const seen = new Set<IssueTrackerKind>();
    for (const tracker of listResult?.trackers ?? []) seen.add(tracker.tracker);
    return [...seen];
  }, [listResult]);

  const entries = useMemo(() => {
    const raw = listResult?.entries ?? [];
    const scopeFilter = filters.scope.trim().toLowerCase();
    if (!scopeFilter) return raw;
    return raw.filter((entry) => entry.scope.toLowerCase() === scopeFilter);
  }, [listResult, filters.scope]);

  const hasMore = Boolean(listResult && Object.keys(listResult.nextCursors).length > 0);
  const selectedProject = selectedSummary
    ? projects.find((item) => item.projectId === selectedSummary.projectId)
    : undefined;

  return (
    <div data-testid="issues-page" className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <IssuesFiltersBar
        filters={filters}
        availableTrackers={availableTrackers}
        availableScopes={listResult?.scopes ?? []}
        writableScopeCount={writableScopes.length}
        loading={loading}
        onFiltersChange={setFilters}
        onToggleCreate={() => setCreating((value) => !value)}
        onToggleBindings={() => setBindingsOpen((value) => !value)}
        bindingsOpen={bindingsOpen}
        onRefresh={() => void loadList()}
        {...(savedViewsStorage !== undefined ? { savedViewsStorage } : {})}
        {...(onDeleteSavedView ? { onDeleteSavedView } : {})}
      />

      {bindingsOpen ? (
        <IssueProjectBindingsPanel
          issueService={issueService}
          projects={projects}
          onChanged={() => void loadList()}
        />
      ) : null}

      {creating && writableScopes.length > 0 ? (
        <IssueCreateForm
          writableScopes={writableScopes}
          onCancel={() => setCreating(false)}
          onCreate={async ({ scope, title, body }) => {
            const project = projects.find((item) => item.projectId === scope.projectId);
            await issueService.create(
              {
                projectId: scope.projectId,
                tracker: scope.tracker,
                host: scope.host,
                scope: scope.scope,
                title,
                body,
              },
              project,
            );
            setCreating(false);
            await loadList();
          }}
        />
      ) : null}

      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto p-4">
          {listError ? (
            <p role="alert" className="mb-3 text-ui-sm text-destructive">
              {listError}
            </p>
          ) : null}

          {listResult && listResult.errors.length > 0 ? (
            <ul data-testid="issues-scope-errors" className="mb-3 flex flex-col gap-1">
              {listResult.errors.map((err) => (
                <li key={`${err.projectId}:${err.scope ?? ""}`} className="text-ui-sm text-warning">
                  {err.projectTitle}: {err.message}
                </li>
              ))}
            </ul>
          ) : null}

          {listResult && listResult.scopes.length > 0 ? (
            <div data-testid="issues-active-scopes" className="mb-3 flex flex-wrap items-center gap-1.5">
              {listResult.scopes.map((scope) => {
                const roleLabel = issueScopeRoleLabel(scope.role);
                return (
                  <Badge key={issueCursorKey(scope.host, scope.scope)} variant="outline">
                    <span>{issueTrackerLabel(scope.tracker)}</span>
                    <span>·</span>
                    <span>{scope.scope}</span>
                    {roleLabel ? <span>({roleLabel})</span> : null}
                    {!scope.writable ? <LockIcon aria-hidden="true" className="size-2.5" /> : null}
                  </Badge>
                );
              })}
            </div>
          ) : null}

          {!loading && entries.length === 0 ? (
            <Empty
              icon={<CircleDotIcon />}
              title={filters.query.trim() ? "No matching issues" : "No issues to show"}
              description={
                projects.length === 0
                  ? "Open a project with a Git host remote or a Linear team binding to browse issues."
                  : "Adjust the tracker, state, or search filters to see more issues."
              }
            />
          ) : (
            <ul data-testid="issues-list" className="flex flex-col gap-1">
              {entries.map((entry) => {
                const key = canonicalIssueKey(entry);
                const selected = selectedSummary !== null && canonicalIssueKey(selectedSummary) === key;
                const roleLabel = issueScopeRoleLabel(entry.scopeRole);
                return (
                  <li key={key}>
                    <IssueLinkPreview issue={entry}>
                      <button
                        type="button"
                        data-testid="issue-list-row"
                        data-issue-key={entry.displayKey}
                        data-issue-scope={entry.scope}
                        data-writable={String(entry.writable)}
                        onClick={() => void loadDetail(entry)}
                        className={cn(
                          "flex w-full min-w-0 items-center gap-2 rounded-lg border border-transparent px-3 py-2 text-left transition-colors hover:bg-hover",
                          selected && "border-border bg-selected",
                        )}
                      >
                        <IssueStateIndicator state={entry.state} />
                        <span className="shrink-0 font-mono text-ui-sm text-foreground-subtle">
                          {entry.displayKey}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-ui-base font-medium text-foreground">
                          {entry.title}
                        </span>
                        <span className="shrink-0 text-ui-xs text-foreground-subtle">
                          {entry.scope}
                        </span>
                        <Badge variant="outline">{issueTrackerLabel(entry.tracker)}</Badge>
                        {roleLabel ? <Badge variant="outline">{roleLabel}</Badge> : null}
                        {!entry.writable ? <Badge variant="secondary">Read-only</Badge> : null}
                      </button>
                    </IssueLinkPreview>
                  </li>
                );
              })}
            </ul>
          )}

          {hasMore ? (
            <div className="mt-3">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={loadingMore}
                data-testid="issues-load-more"
                onClick={() => void handleLoadMore()}
              >
                {loadingMore ? "Loading…" : "Load more"}
              </Button>
            </div>
          ) : null}
        </div>

        {selectedSummary ? (
          <aside className="flex min-h-0 w-96 max-w-1/2 shrink-0 flex-col border-l border-border">
            {loadingDetail && !selectedDetail ? (
              <div className="p-4 text-ui-sm text-foreground-subtle">Loading issue…</div>
            ) : detailError && !selectedDetail ? (
              <div className="p-4 text-ui-sm text-destructive">{detailError}</div>
            ) : selectedDetail ? (
              <IssueDetailPanel
                detail={selectedDetail}
                issueService={issueService}
                project={selectedProject}
                projects={projects}
                activeThread={activeThread}
                refreshing={loadingDetail}
                onRefresh={() => void loadDetail(selectedSummary)}
                onMutated={() => {
                  void loadDetail(selectedSummary);
                  void loadList();
                }}
                onSelectPullRequest={onSelectPullRequest}
                onOpenThread={onOpenThread}
              />
            ) : null}
          </aside>
        ) : null}
      </div>
    </div>
  );
}
