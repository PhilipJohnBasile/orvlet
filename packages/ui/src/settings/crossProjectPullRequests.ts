// Cross-project pull requests (row 3202): the Pull requests settings page lists the open pull requests
// of every open project in one place. Pure aggregation and saved-view filtering, so the page and its tests share one rule.
import {
  normalizePullRequestFilterState,
  type PullRequestFilterState,
} from "@orvlet/shared/saved-views";

export interface CrossProjectProjectRef {
  key: string;
  label: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface CrossProjectPullRequestLike {
  number: number;
  title: string;
  state: "open" | "closed" | "merged" | string;
  author?: string;
  updatedAt?: string;
  url?: string;
  repository?: string;
}

export interface CrossProjectPullRequestRow {
  key: string;
  projectKey: string;
  projectLabel: string;
  workspacePath: string;
  workspaceIdentity?: string;
  request: CrossProjectPullRequestLike;
}

export interface CrossProjectPullRequestResult {
  rows: CrossProjectPullRequestRow[];
  errors: Array<{ projectKey: string; projectLabel: string; message: string }>;
}

export function collectCrossProjectPullRequests(
  projects: readonly CrossProjectProjectRef[],
  results: ReadonlyArray<{ project: CrossProjectProjectRef; ok: true; requests: readonly CrossProjectPullRequestLike[] } | { project: CrossProjectProjectRef; ok: false; message: string }>,
): CrossProjectPullRequestResult {
  const rows: CrossProjectPullRequestRow[] = [];
  const errors: CrossProjectPullRequestResult["errors"] = [];
  for (const result of results) {
    if (!result.ok) {
      errors.push({ projectKey: result.project.key, projectLabel: result.project.label, message: result.message });
      continue;
    }
    for (const request of result.requests) {
      rows.push({
        key: `${result.project.key}\u0000${request.repository ?? ""}\u0000${request.number}`,
        projectKey: result.project.key,
        projectLabel: result.project.label,
        workspacePath: result.project.workspacePath,
        ...(result.project.workspaceIdentity ? { workspaceIdentity: result.project.workspaceIdentity } : {}),
        request,
      });
    }
  }
  rows.sort((a, b) => {
    const project = a.projectLabel.localeCompare(b.projectLabel);
    if (project !== 0) return project;
    const updated = (b.request.updatedAt ?? "").localeCompare(a.request.updatedAt ?? "");
    return updated !== 0 ? updated : b.request.number - a.request.number;
  });
  return { rows, errors };
}

export function filterAndSortCrossProjectPullRequests(
  rows: readonly CrossProjectPullRequestRow[],
  rawFilters: Partial<PullRequestFilterState>,
): CrossProjectPullRequestRow[] {
  const filters = normalizePullRequestFilterState(rawFilters);
  const projectSet = filters.projectKeys.length > 0 ? new Set(filters.projectKeys) : null;
  const query = filters.query.toLowerCase();

  const filtered = rows.filter((row) => {
    if (projectSet && !projectSet.has(row.projectKey)) return false;
    if (filters.state !== "all" && row.request.state.toLowerCase() !== filters.state) return false;
    if (!query) return true;
    const haystack = [
      row.projectLabel,
      `#${row.request.number}`,
      String(row.request.number),
      row.request.title,
      row.request.author ?? "",
      row.request.repository ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(query);
  });

  return filtered.sort((a, b) => {
    if (filters.sort === "updated") {
      const updated = (b.request.updatedAt ?? "").localeCompare(a.request.updatedAt ?? "");
      if (updated !== 0) return updated;
      return b.request.number - a.request.number;
    }
    if (filters.sort === "number") {
      const diff = b.request.number - a.request.number;
      return diff !== 0 ? diff : a.projectLabel.localeCompare(b.projectLabel);
    }
    const project = a.projectLabel.localeCompare(b.projectLabel);
    if (project !== 0) return project;
    const updated = (b.request.updatedAt ?? "").localeCompare(a.request.updatedAt ?? "");
    return updated !== 0 ? updated : b.request.number - a.request.number;
  });
}
