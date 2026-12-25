// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// List aggregation, URL resolution, and detail normalization helpers for UnifiedIssueService.
import { parseLinearTeamScope } from "@orvlet/shared/linear-issues";
import {
  issueCursorKey,
  type IssueDetail,
  type IssueListError,
  type IssueListInput,
  type IssueListResult,
  type IssueProjectDescriptor,
  type IssueSummary,
  type IssueTrackerSummary,
} from "@orvlet/shared/unified-issues";
import type { ResolveIssueUrlResult } from "./issues.js";
import {
  driverContextOf,
  parseIssueUrlWithProjectHosts,
  resolveAllProjectScopes,
  runWithConcurrency,
  type ScopeResolutionDeps,
  type SupportedProjectScope,
} from "./issueScopeResolution.js";
import {
  IssueServiceError,
  isStandaloneIssueTracker,
  isTrackerUnavailableCode,
  parseHttpUrl,
  redactIssueDetail,
  type TrackerIssueDetail,
} from "./issueTrackerTypes.js";

export function toIssueDetail(scope: SupportedProjectScope, issue: TrackerIssueDetail): IssueDetail {
  return {
    ...issue,
    projectId: scope.project.projectId,
    projectTitle: scope.project.projectTitle,
    tracker: scope.tracker,
    host: scope.host,
    scope: scope.scope,
    writable: scope.writable,
    scopeRole: scope.role,
    capabilities: scope.driver.capabilities,
    commentsTruncated: issue.commentsCursor !== null,
  };
}

export function normalizeIssueError(operation: string, error: unknown): IssueServiceError {
  if (error instanceof IssueServiceError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new IssueServiceError({ code: "failed", operation, message: redactIssueDetail(message), cause: error });
}

export async function listIssuesAcrossScopes(
  input: Required<Pick<IssueListInput, "state" | "limit" | "sort">> &
    Omit<IssueListInput, "state" | "limit" | "sort">,
  allProjects: readonly IssueProjectDescriptor[],
  scopeDeps: ScopeResolutionDeps,
): Promise<IssueListResult> {
  const filteredProjects = input.projectId
    ? allProjects.filter((p) => p.projectId === input.projectId)
    : allProjects;
  const { supported, unimplemented } = await resolveAllProjectScopes(filteredProjects, scopeDeps, {
    ...(input.tracker ? { tracker: input.tracker } : {}),
  });
  const hostFilter = input.host?.trim().toLowerCase();

  const scopes = new Map<string, SupportedProjectScope>();
  for (const item of supported) {
    if (hostFilter && item.host.toLowerCase() !== hostFilter) continue;
    const key = issueCursorKey(item.host, item.scope);
    const existing = scopes.get(key);
    if (!existing || (!existing.writable && item.writable)) {
      scopes.set(key, item);
    }
  }

  const trackers = new Map<string, IssueTrackerSummary>();
  const counted = new Set<string>();
  for (const item of supported) {
    const countKey = `${item.tracker}\0${item.host.toLowerCase()}\0${item.project.projectId}`;
    if (counted.has(countKey)) continue;
    counted.add(countKey);
    const mapKey = `${item.tracker}:${item.host.toLowerCase()}`;
    const prev = trackers.get(mapKey);
    trackers.set(
      mapKey,
      prev
        ? { ...prev, projectCount: prev.projectCount + 1 }
        : {
            tracker: item.tracker,
            host: item.host,
            projectCount: 1,
            capabilities: item.driver.capabilities,
            configured: true,
            detail: null,
          },
    );
  }

  const entries: IssueSummary[] = [];
  const errors: IssueListError[] = [];
  const nextCursors: Record<string, string> = {};

  await runWithConcurrency([...scopes.values()], 4, async (scopeItem) => {
    const cursorKey = issueCursorKey(scopeItem.host, scopeItem.scope);
    if (input.cursors !== undefined && input.cursors[cursorKey] === undefined) return;
    const cursor = input.cursors?.[cursorKey];
    try {
      const page = await scopeItem.driver.listIssues({
        ...driverContextOf(scopeItem),
        state: input.state,
        limit: input.limit,
        ...(input.query ? { query: input.query } : {}),
        ...(input.labels ? { labels: input.labels } : {}),
        ...(input.assignee ? { assignee: input.assignee } : {}),
        sort: input.sort,
        ...(cursor ? { cursor } : {}),
      });
      for (const item of page.items) {
        entries.push({
          ...item,
          projectId: scopeItem.project.projectId,
          projectTitle: scopeItem.project.projectTitle,
          tracker: scopeItem.tracker,
          host: scopeItem.host,
          scope: scopeItem.scope,
          writable: scopeItem.writable,
          scopeRole: scopeItem.role,
        });
      }
      if (page.nextCursor !== null) nextCursors[cursorKey] = page.nextCursor;
    } catch (error) {
      const failure = normalizeIssueError("list", error);
      if (cursor !== undefined) nextCursors[cursorKey] = cursor;
      const mapKey = `${scopeItem.tracker}:${scopeItem.host.toLowerCase()}`;
      const summary = trackers.get(mapKey);
      if (summary && isTrackerUnavailableCode(failure.code)) {
        trackers.set(mapKey, { ...summary, configured: false, detail: failure.message });
      }
      const multiScope = supported.some(
        (other) =>
          other.project.projectId === scopeItem.project.projectId &&
          other.scope.toLowerCase() !== scopeItem.scope.toLowerCase(),
      );
      errors.push({
        projectId: scopeItem.project.projectId,
        projectTitle: multiScope
          ? `${scopeItem.project.projectTitle} (${scopeItem.scope})`
          : scopeItem.project.projectTitle,
        scope: scopeItem.scope,
        message: failure.message,
      });
    }
  });

  for (const [host, info] of unimplemented) {
    trackers.set(`${info.tracker}:${host.toLowerCase()}`, {
      tracker: info.tracker,
      host,
      projectCount: info.projectIds.size,
      capabilities: null,
      configured: false,
      detail: "Issues cannot be browsed for this host yet.",
    });
  }

  entries.sort((a, b) =>
    input.sort === "created"
      ? b.createdAt.localeCompare(a.createdAt)
      : b.updatedAt.localeCompare(a.updatedAt),
  );
  return {
    trackers: [...trackers.values()],
    entries,
    errors,
    nextCursors,
    scopes: [...scopes.values()].map((item) => ({
      projectId: item.project.projectId,
      tracker: item.tracker,
      host: item.host,
      scope: item.scope,
      writable: item.writable,
      role: item.role,
    })),
  };
}

export async function resolveIssueUrlAcrossScopes(
  rawUrl: string,
  allProjects: readonly IssueProjectDescriptor[],
  scopeDeps: ScopeResolutionDeps,
  preferredProjectId?: string,
): Promise<ResolveIssueUrlResult> {
  const { supported } = await resolveAllProjectScopes(allProjects, scopeDeps);
  const parsed = parseIssueUrlWithProjectHosts(rawUrl, scopeDeps.registry, supported);
  if (!parsed) {
    throw new IssueServiceError({
      code: "not-found",
      operation: "resolveUrl",
      message: "This is not a recognised issue URL.",
    });
  }
  const { driver, link } = parsed;
  const onTracker = supported.filter(
    (candidate) =>
      candidate.tracker === driver.kind &&
      (candidate.host.toLowerCase() === link.host.toLowerCase() ||
        (candidate.authority ?? candidate.host).toLowerCase() === link.authority.toLowerCase()),
  );
  const pick = (items: readonly SupportedProjectScope[]) =>
    items.find((item) => item.project.projectId === preferredProjectId) ?? items[0];
  const targetScope = link.scope.toLowerCase();
  if (driver.kind === "linear") {
    const matches = onTracker.filter((item) => parseLinearTeamScope(item.scope).team.toLowerCase() === targetScope);
    const preferred = matches.filter((item) => item.project.projectId === preferredProjectId);
    const candidates = preferred.length ? preferred : matches;
    const checked = new Set<string>();
    let verified: ResolveIssueUrlResult | undefined;
    for (const scope of candidates) {
      const account = parseLinearTeamScope(scope.scope).account ?? "";
      if (checked.has(account)) continue;
      checked.add(account);
      const issue = await driver.getIssue({ ...driverContextOf(scope), key: link.key }).catch((error: unknown) => {
        if (error instanceof IssueServiceError && error.code === "not-found") return null;
        throw error;
      });
      const canonicalUrl = issue ? parseHttpUrl(issue.url) : null;
      const canonical = canonicalUrl ? driver.parseIssueUrl(canonicalUrl) : null;
      if (!issue || !canonical || canonical.workspace !== link.workspace || canonical.key !== link.key) continue;
      if (verified) {
        throw new IssueServiceError({
          code: "invalid", operation: "resolveUrl", tracker: "linear",
          message: "More than one Linear account can resolve this issue. Select an issue from its scoped list.",
        });
      }
      verified = {
        projectId: scope.project.projectId, tracker: "linear", host: scope.host, scope: scope.scope,
        key: link.key, writable: scope.writable, url: issue.url, issue: toIssueDetail(scope, issue),
      };
    }
    if (verified) return verified;
    if (candidates.length) {
      throw new IssueServiceError({
        code: "not-found", operation: "resolveUrl", tracker: "linear",
        message: "This issue URL does not belong to a connected workspace for its team.",
      });
    }
  }
  const own =
    pick(onTracker.filter((item) => item.scope.toLowerCase() === targetScope)) ??
    (link.scopeAlias
      ? pick(onTracker.filter((item) => item.scope.toLowerCase() === link.scopeAlias!.toLowerCase()))
      : undefined);
  const lender = own ?? pick(onTracker);
  if (!lender) {
    throw new IssueServiceError({
      code: "unsupported",
      operation: "resolveUrl",
      tracker: driver.kind,
      message: `No open project is configured for ${driver.kind} on ${link.host}.`,
    });
  }
  const served: SupportedProjectScope = {
    ...lender,
    scope: own ? own.scope : lender.tracker === "linear" && lender.scope.includes("/")
      ? `${parseLinearTeamScope(lender.scope).account}/${link.scope}`
      : link.scope,
    writable: Boolean(own && own.writable),
    role: own ? own.role : "external",
  };
  const base: ResolveIssueUrlResult = {
    projectId: served.project.projectId,
    tracker: served.tracker,
    host: served.host,
    scope: served.scope,
    key: link.key,
    writable: served.writable,
    url: rawUrl,
  };

  if (!isStandaloneIssueTracker(driver)) return base;
  const issue = await driver.getIssue({ ...driverContextOf(served), key: link.key });
  const canonicalUrl = parseHttpUrl(issue.url);
  const canonical = canonicalUrl ? driver.parseIssueUrl(canonicalUrl) : null;
  if (!canonical || (link.workspace && canonical.workspace !== link.workspace)) {
    throw new IssueServiceError({
      code: "not-found",
      operation: "resolveUrl",
      tracker: driver.kind,
      message: "This issue URL does not belong to the connected workspace.",
    });
  }
  return { ...base, url: issue.url, issue: toIssueDetail(served, issue) };
}

export async function projectScopeAcrossProjects(
  projectId: string,
  list: readonly IssueProjectDescriptor[],
  scopeDeps: ScopeResolutionDeps,
  createTarget?: { scope?: string },
) {
  const matching = list.filter((p) => p.projectId === projectId);
  const { supported } = await resolveAllProjectScopes(matching, scopeDeps);
  const requestedScope = createTarget?.scope?.trim().toLowerCase();
  const writable = supported.filter((scope) => scope.writable);
  if (createTarget && !requestedScope && writable.filter((scope) => scope.tracker === "linear").length > 1) {
    throw new IssueServiceError({
      code: "invalid", operation: "create", tracker: "linear",
      message: "Pass scope to select one of the project's bound Linear teams.",
    });
  }
  const own = requestedScope
    ? writable.find((scope) => scope.scope.toLowerCase() === requestedScope)
    : writable[0] ?? supported[0];
  if (!own) {
    throw new IssueServiceError({
      code: "unsupported",
      operation: "projectScope",
      message: `Project "${projectId}" has no supported issue tracker.`,
    });
  }
  return {
    projectId: own.project.projectId,
    tracker: own.tracker,
    host: own.host,
    scope: own.scope,
    writable: own.writable,
  };
}
