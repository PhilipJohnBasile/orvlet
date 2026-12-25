// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Settings → Git → Pull requests across projects (row 3202 & specs/saved-filter-views.md):
// one list for every open project with project scope, state, involvement, search, sort, and saved filter views.
import { useCallback, useEffect, useMemo, useState } from "react";
import { ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import type { IGitService } from "@orvlet/services";
import type { GitHubCheck, GitHubPullRequestReviewInboxFilter } from "@orvlet/shared";
import {
  DEFAULT_PULL_REQUEST_FILTER_STATE,
  type PullRequestFilterInvolvement,
  type PullRequestFilterState,
  type PullRequestFilterStateValue,
} from "@orvlet/shared/saved-views";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import {
  buildPullRequestPrefetchKey,
  sharedPullRequestPrefetchCache,
  usePullRequestHoverPrefetch,
} from "@/git-action-menu/pullRequestPrefetchCache.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { purgeLocalStorageResidueSoon } from "@/lib/localStorageResidue.js";
import {
  PULL_REQUEST_SAVED_VIEWS_CONFIG,
  SavedViewsMenu,
  type SavedViewsStorageLike,
} from "@/saved-views/index.js";
import { CrossProjectPullRequestsFilterBar } from "@/settings/CrossProjectPullRequestsFilterBar.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { useSettingsProjects } from "@/settings/SettingsScopeBar.js";
import {
  collectCrossProjectPullRequests,
  filterAndSortCrossProjectPullRequests,
  type CrossProjectProjectRef,
  type CrossProjectPullRequestLike,
  type CrossProjectPullRequestResult,
} from "@/settings/crossProjectPullRequests.js";

const INBOX_FILTER_MAP: Record<
  Exclude<PullRequestFilterInvolvement, "all">,
  GitHubPullRequestReviewInboxFilter
> = {
  authored: "authored",
  reviewing: "review-requested",
  assigned: "assigned",
};

function stateLabel(state: string): string {
  return state === "merged" ? "Merged" : state === "closed" ? "Closed" : "Open";
}

function parseStateFilter(value: string): PullRequestFilterStateValue {
  if (value === "all" || value === "closed" || value === "merged") return value;
  return "open";
}

function summarizePrefetchedChecks(checks: readonly GitHubCheck[]): string {
  if (checks.length === 0) return "No checks";
  const failed = checks.filter((c) => c.state === "fail").length;
  const pending = checks.filter((c) => c.state === "pending").length;
  const passed = checks.filter((c) => c.state === "pass").length;
  if (failed > 0) return `${failed} failing`;
  if (pending > 0) return `${pending} pending`;
  if (passed > 0) return `${passed} passing`;
  return `${checks.length} checks`;
}

export interface CrossProjectPullRequestsViewProps {
  projects: readonly CrossProjectProjectRef[];
  gitService: Pick<IGitService, "listPullRequests"> &
    Partial<
      Pick<
        IGitService,
        "listPullRequestReviewInbox" | "getPullRequestByNumber" | "getPullRequestChecks"
      >
    >;
  onOpenExternal: (url: string) => void;
  storage?: SavedViewsStorageLike | null;
  onDeleteSavedView?: () => void;
  offlineMode?: boolean;
}

export function CrossProjectPullRequestsView({
  projects,
  gitService,
  onOpenExternal,
  storage,
  onDeleteSavedView,
  offlineMode = false,
}: CrossProjectPullRequestsViewProps) {
  const [filters, setFilters] = useState<PullRequestFilterState>(DEFAULT_PULL_REQUEST_FILTER_STATE);
  const [result, setResult] = useState<CrossProjectPullRequestResult>({ rows: [], errors: [] });
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [prefetchedChecksByKey, setPrefetchedChecksByKey] = useState<Record<string, string>>({});
  const hoverPrefetch = usePullRequestHoverPrefetch(sharedPullRequestPrefetchCache, {
    offlineMode,
  });
  const projectByKey = useMemo(
    () => new Map(projects.map((project) => [project.key, project])),
    [projects],
  );
  const scheduleRowPrefetch = useCallback(
    (projectKey: string, number: number) => {
      if (offlineMode) return;
      if (!gitService.getPullRequestByNumber && !gitService.getPullRequestChecks) return;
      const project = projectByKey.get(projectKey);
      if (!project) return;
      const workspaceKey = project.workspaceIdentity?.trim() || project.workspacePath;
      const cacheKey = buildPullRequestPrefetchKey(workspaceKey, number);
      const cached = sharedPullRequestPrefetchCache.get(cacheKey);
      if (cached?.checks) {
        setPrefetchedChecksByKey((current) =>
          current[cacheKey] ? current : { ...current, [cacheKey]: summarizePrefetchedChecks(cached.checks!) },
        );
        return;
      }
      const target = {
        workspacePath: project.workspacePath,
        ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
        number,
      };
      hoverPrefetch.schedule(cacheKey, async () => {
        const [detailsRes, checksRes] = await Promise.all([
          gitService.getPullRequestByNumber ? gitService.getPullRequestByNumber(target) : Promise.resolve(null),
          gitService.getPullRequestChecks ? gitService.getPullRequestChecks(target) : Promise.resolve(null),
        ]);
        const checks = checksRes?.ok ? checksRes.value : undefined;
        if (checks) {
          setPrefetchedChecksByKey((current) => ({
            ...current,
            [cacheKey]: summarizePrefetchedChecks(checks),
          }));
        }
        return {
          pullRequest: null,
          ...(detailsRes?.ok ? { details: detailsRes.value } : {}),
          ...(checks ? { checks } : {}),
          fetchedAt: Date.now(),
        };
      });
    },
    [gitService, hoverPrefetch, offlineMode, projectByKey],
  );

  const scopedProjects = useMemo(() => {
    if (filters.projectKeys.length === 0) return projects;
    const allowed = new Set(filters.projectKeys);
    return projects.filter((project) => allowed.has(project.key));
  }, [projects, filters.projectKeys]);

  useEffect(() => {
    if (scopedProjects.length === 0) {
      setResult({ rows: [], errors: [] });
      setBusy(false);
      return;
    }
    let cancelled = false;
    setBusy(true);
    void (async () => {
      const answers = await Promise.all(
        scopedProjects.map(
          async (
            project,
          ): Promise<
            | { project: CrossProjectProjectRef; ok: true; requests: CrossProjectPullRequestLike[] }
            | { project: CrossProjectProjectRef; ok: false; message: string }
          > => {
            try {
              const target = {
                workspacePath: project.workspacePath,
                ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
              };
              const listed =
                filters.involvement !== "all" && gitService.listPullRequestReviewInbox
                  ? await gitService.listPullRequestReviewInbox({
                      ...target,
                      filter: INBOX_FILTER_MAP[filters.involvement],
                    })
                  : await gitService.listPullRequests({ ...target, state: filters.state });
              if (!listed.ok) return { project, ok: false, message: listed.error.message };
              return {
                project,
                ok: true,
                requests: listed.value.map((request) => ({
                  number: request.number,
                  title: request.title,
                  state: request.state,
                  ...(request.author ? { author: request.author } : {}),
                  ...(request.updatedAt ? { updatedAt: request.updatedAt } : {}),
                  url: request.url,
                })),
              };
            } catch (error) {
              return {
                project,
                ok: false,
                message: error instanceof Error ? error.message : String(error),
              };
            }
          },
        ),
      );
      if (!cancelled) {
        setResult(collectCrossProjectPullRequests(scopedProjects, answers));
        setBusy(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [filters.involvement, filters.state, gitService, reload, scopedProjects]);

  const visibleRows = useMemo(
    () => filterAndSortCrossProjectPullRequests(result.rows, filters),
    [result.rows, filters],
  );

  return (
    <SettingsSubsection
      title="Pull requests across projects"
      description="Every open project's pull requests in one list. Sign in to GitHub in a project's Git pane to list its pull requests."
    >
      <SettingsRow
        label="Pull requests"
        description={
          busy
            ? "Reading pull requests…"
            : `${visibleRows.length} pull request${visibleRows.length === 1 ? "" : "s"} across ${scopedProjects.length} open project${scopedProjects.length === 1 ? "" : "s"}.`
        }
        control={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Select
              value={filters.state}
              onValueChange={(value) =>
                setFilters((current) => ({ ...current, state: parseStateFilter(value) }))
              }
            >
              <SelectTrigger aria-label="Pull request state" className="w-28" data-testid="cross-project-pr-state">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="open">Open</SelectItem>
                <SelectItem value="closed">Closed</SelectItem>
                <SelectItem value="merged">Merged</SelectItem>
                <SelectItem value="all">All</SelectItem>
              </SelectContent>
            </Select>
            <SavedViewsMenu
              config={PULL_REQUEST_SAVED_VIEWS_CONFIG}
              filters={filters}
              onApply={setFilters}
              size="sm"
              {...(storage !== undefined ? { storage } : {})}
              {...(onDeleteSavedView ? { onDeletePersist: onDeleteSavedView } : {})}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              data-testid="cross-project-pr-refresh"
              onClick={() => setReload((value) => value + 1)}
            >
              <RefreshCwIcon aria-hidden="true" className="size-3.5" /> Refresh
            </Button>
          </div>
        }
      />

      <CrossProjectPullRequestsFilterBar
        projects={projects}
        filters={filters}
        onFiltersChange={setFilters}
      />

      {result.errors.map((error) => (
        <p
          key={error.projectKey}
          className="px-4 pb-3 text-ui-sm text-foreground-subtle"
          data-testid="cross-project-pr-error"
        >
          {error.projectLabel}: {error.message}
        </p>
      ))}
      {visibleRows.length === 0 && !busy ? (
        <p
          className="px-4 pb-3 text-ui-sm text-foreground-subtle"
          data-testid="cross-project-pr-empty"
        >
          No pull request to show.
        </p>
      ) : (
        <ul className="flex flex-col" data-testid="cross-project-pr-list">
          {visibleRows.map((row) => {
            const project = projectByKey.get(row.projectKey);
            const cacheKey = project
              ? buildPullRequestPrefetchKey(
                  project.workspaceIdentity?.trim() || project.workspacePath,
                  row.request.number,
                )
              : null;
            const prefetchedSummary = cacheKey ? prefetchedChecksByKey[cacheKey] : undefined;
            return (
            <li
              key={row.key}
              className="flex min-w-0 items-center gap-3 border-t border-border px-4 py-2 text-ui-sm"
              data-project={row.projectKey}
              onMouseEnter={() => scheduleRowPrefetch(row.projectKey, row.request.number)}
              onMouseLeave={() => cacheKey && hoverPrefetch.cancel(cacheKey)}
              onFocus={() => scheduleRowPrefetch(row.projectKey, row.request.number)}
              onBlur={() => cacheKey && hoverPrefetch.cancel(cacheKey)}
            >
              <span className="w-40 shrink-0 truncate text-foreground-subtle">
                {row.projectLabel}
              </span>
              <span className="min-w-0 flex-1 truncate">
                #{row.request.number} {row.request.title}
              </span>
              {prefetchedSummary ? (
                <span
                  className="shrink-0 rounded bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle"
                  data-testid="cross-project-pr-prefetched-checks"
                >
                  {prefetchedSummary}
                </span>
              ) : null}
              <span className="shrink-0 text-foreground-subtle">{stateLabel(row.request.state)}</span>
              {row.request.author ? (
                <span className="w-24 shrink-0 truncate text-foreground-subtle">
                  {row.request.author}
                </span>
              ) : null}
              {row.request.url ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="cross-project-pr-open"
                  onClick={() => onOpenExternal(row.request.url!)}
                >
                  Open <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
                </Button>
              ) : null}
            </li>
            );
          })}
        </ul>
      )}
    </SettingsSubsection>
  );
}

export function CrossProjectPullRequestsSection() {
  const projects = useSettingsProjects();
  const { gitService } = useServices();
  const settings = useOptionalSettingsSnapshot();
  const platform = usePlatform();
  return (
    <CrossProjectPullRequestsView
      projects={projects}
      gitService={gitService}
      offlineMode={settings?.offlineMode === true}
      onOpenExternal={(url) => void platform.openExternal(url)}
      onDeleteSavedView={() => purgeLocalStorageResidueSoon(platform)}
    />
  );
}
