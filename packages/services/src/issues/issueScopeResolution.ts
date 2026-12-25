// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Project scope resolution, fork+upstream deduplication, self-hosted URL parsing,
// and strict `requireWritable` enforcement (specs/unified-issues-hub.md).
import type { ForgeKind } from "@orvlet/shared";
import { parseLinearTeamScope } from "@orvlet/shared/linear-issues";
import {
  issueProjectWorkspaceKey,
  type IssueProjectDescriptor,
  type IssueScopeRef,
  type IssueScopeRole,
  type IssueTrackerBinding,
  type IssueTrackerKind,
  type StandaloneTrackerProjectBinding,
} from "@orvlet/shared/unified-issues";
import type { GitCommandProvider } from "../git/providers/gitCommandProvider.js";
import { parseForgejoIssueUrl } from "./drivers/forgejoIssueDriver.js";
import { parseGitHubIssueUrl } from "./drivers/githubIssueDriver.js";
import { parseGitLabIssueUrl } from "./drivers/gitlabIssueDriver.js";
import { resolveGitHostIssueBindings } from "./issueRemoteResolver.js";
import type { IssueTrackerRegistry } from "./issueTrackerRegistry.js";
import {
  IssueServiceError,
  isStandaloneIssueTracker,
  parseHttpUrl,
  type IssueTrackerDriver,
  type ParsedIssueUrl,
  type TrackerDriverContext,
} from "./issueTrackerTypes.js";
import type { ProjectTrackerBindingsStore } from "./threadIssuesStore.js";

export interface SupportedProjectScope extends IssueTrackerBinding {
  project: IssueProjectDescriptor;
  driver: IssueTrackerDriver;
}

export interface ScopeResolutionDeps {
  registry: IssueTrackerRegistry;
  bindings: ProjectTrackerBindingsStore;
  git?: Pick<GitCommandProvider, "run">;
  hostKindFor?: (host: string) => Promise<ForgeKind | null>;
}

export const READ_ONLY_DETAIL =
  "This issue belongs to a read-only or external scope outside the project's writable scopes and cannot be changed from here.";

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = Array.from({ length: items.length }) as R[];
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
  return results;
}

function resolveStandaloneBinding(
  binding: StandaloneTrackerProjectBinding | undefined,
  registry: IssueTrackerRegistry,
): IssueTrackerBinding | null {
  if (!binding) return null;
  const driver = registry.get(binding.tracker);
  if (!driver || !isStandaloneIssueTracker(driver)) return null;
  return {
    tracker: binding.tracker,
    host: driver.standalone.host,
    scope: binding.scope,
    writable: true,
    role: "standalone",
  };
}

/**
 * Resolves all tracker scopes for one project: its standalone Linear binding leads (if set),
 * followed by its Git-host scopes (including fork + upstream when both remotes exist).
 */
export async function resolveProjectTrackers(
  project: IssueProjectDescriptor,
  binding: StandaloneTrackerProjectBinding | undefined,
  deps: ScopeResolutionDeps,
): Promise<IssueTrackerBinding[]> {
  const standalone = resolveStandaloneBinding(binding, deps.registry);
  const gitHost = await resolveGitHostIssueBindings(project, {
    ...(deps.git ? { git: deps.git } : {}),
    ...(deps.hostKindFor ? { hostKindFor: deps.hostKindFor } : {}),
  });
  if (!standalone) return gitHost;
  const scopes = new Set([standalone.scope, ...(binding?.additionalScopes ?? [])].map((scope) => scope.toUpperCase()));
  return [...Array.from(scopes, (scope) => ({ ...standalone, scope })), ...gitHost];
}

export async function resolveAllProjectScopes(
  projects: readonly IssueProjectDescriptor[],
  deps: ScopeResolutionDeps,
  filter: { host?: string; authority?: string; tracker?: IssueTrackerKind } = {},
): Promise<{
  supported: SupportedProjectScope[];
  unimplemented: Map<string, { tracker: IssueTrackerKind; projectIds: Set<string> }>;
}> {
  if (projects.length === 0) return { supported: [], unimplemented: new Map() };
  const allBindings = await deps.bindings.list();
  const bindingByProject = new Map(allBindings.map((entry) => [entry.workspaceKey ?? entry.projectId, entry]));

  const resolvedLists = await runWithConcurrency(projects, 4, async (project) => {
    const key = issueProjectWorkspaceKey(project);
    const exact = bindingByProject.get(key);
    const legacy = !project.workspaceIdentity?.trim() ? bindingByProject.get(project.projectId) : undefined;
    const binding = exact?.workspaceKey === key || exact?.projectId === project.projectId
      ? exact
      : legacy?.workspaceKey === undefined ? legacy : undefined;
    const candidates = await resolveProjectTrackers(project, binding, deps);
    return candidates.map((candidate) => ({ project, ...candidate }));
  });

  const hostFilter = filter.host?.trim().toLowerCase();
  const authorityFilter = filter.authority?.trim().toLowerCase();
  const supported: SupportedProjectScope[] = [];
  const unimplemented = new Map<string, { tracker: IssueTrackerKind; projectIds: Set<string> }>();

  for (const candidate of resolvedLists.flat()) {
    if (filter.tracker && candidate.tracker !== filter.tracker) continue;
    const candidateHost = candidate.host.toLowerCase();
    const candidateAuthority = (candidate.authority ?? candidate.host).toLowerCase();
    if (
      hostFilter !== undefined &&
      candidateHost !== hostFilter &&
      candidateAuthority !== authorityFilter &&
      candidateHost !== authorityFilter
    ) {
      continue;
    }
    const driver = deps.registry.get(candidate.tracker);
    if (!driver) {
      const existing = unimplemented.get(candidate.host);
      if (existing) existing.projectIds.add(candidate.project.projectId);
      else unimplemented.set(candidate.host, { tracker: candidate.tracker, projectIds: new Set([candidate.project.projectId]) });
      continue;
    }
    supported.push({ ...candidate, driver });
  }
  return { supported, unimplemented };
}

/**
 * Finds the project scope serving a reference and whether it is writable.
 * - Exact matching project scope keeps its declared `writable` flag (false for read-only upstream!).
 * - External scope on the same tracker/host is served through a matching project's credentials
 *   with `writable: false` and `role: "external"`.
 */
export async function requireProjectForRef(
  ref: IssueScopeRef,
  projects: readonly IssueProjectDescriptor[],
  deps: ScopeResolutionDeps,
): Promise<SupportedProjectScope> {
  const targetProjects = projects.filter((project) => project.projectId === ref.projectId);
  const { supported } = await resolveAllProjectScopes(targetProjects, deps);
  const host = ref.host?.trim().toLowerCase();
  const onHost = supported.filter(
    (candidate) =>
      candidate.tracker === ref.tracker &&
      (host === undefined ||
        candidate.host.toLowerCase() === host ||
        (candidate.authority ?? candidate.host).toLowerCase() === host),
  );
  const normalizedScope = ref.scope.trim();
  const own = onHost.find((candidate) => candidate.scope.toLowerCase() === normalizedScope.toLowerCase());
  const served = own ?? (ref.tracker === "linear"
    ? onHost.find((candidate) => parseLinearTeamScope(candidate.scope).account === parseLinearTeamScope(normalizedScope).account)
    : onHost[0]);
  if (!served) {
    throw new IssueServiceError({
      code: "unsupported",
      operation: "requireProject",
      tracker: ref.tracker,
      message: `No supported ${ref.tracker} tracker is available for project "${ref.projectId}".`,
    });
  }
  const role: IssueScopeRole = own ? own.role : "external";
  return {
    ...served,
    scope: own ? own.scope : normalizedScope,
    writable: Boolean(own && own.writable),
    role,
  };
}

/** Strict write guard: refuses every mutation outside the project's explicit writable scopes. */
export async function requireWritableProjectForRef(
  ref: IssueScopeRef,
  operation: string,
  projects: readonly IssueProjectDescriptor[],
  deps: ScopeResolutionDeps,
): Promise<SupportedProjectScope> {
  const resolved = await requireProjectForRef(ref, projects, deps);
  if (!resolved.writable) {
    throw new IssueServiceError({
      code: "read-only",
      operation,
      tracker: resolved.tracker,
      message: READ_ONLY_DETAIL,
    });
  }
  return resolved;
}

export function driverContextOf(resolved: SupportedProjectScope): TrackerDriverContext {
  return {
    cwd: resolved.project.workspacePath,
    ...(resolved.project.workspaceIdentity ? { workspaceIdentity: resolved.project.workspaceIdentity } : {}),
    host: resolved.host,
    ...(resolved.authority ? { authority: resolved.authority } : {}),
    ...(resolved.scheme ? { scheme: resolved.scheme } : {}),
    ...(resolved.subPath !== undefined ? { subPath: resolved.subPath } : {}),
    ...(resolved.azure !== undefined ? { azure: resolved.azure } : {}),
    scope: resolved.scope,
  };
}

/** Parses an issue URL, falling back to self-hosted project hosts whose hostnames don't reveal the forge. */
export function parseIssueUrlWithProjectHosts(
  rawUrl: string,
  registry: IssueTrackerRegistry,
  supported: readonly SupportedProjectScope[],
): { driver: IssueTrackerDriver; link: ParsedIssueUrl } | null {
  const direct = registry.parseUrl(rawUrl);
  if (direct) return direct;
  const parsed = parseHttpUrl(rawUrl);
  if (!parsed) return null;
  const host = parsed.hostname.toLowerCase();
  const authority = parsed.host.toLowerCase();
  for (const scope of supported) {
    const scopeHost = scope.host.toLowerCase();
    const scopeAuth = (scope.authority ?? scope.host).toLowerCase();
    if (scopeHost !== host && scopeAuth !== authority && scopeHost !== authority) continue;
    let link: ParsedIssueUrl | null = null;
    if (scope.tracker === "github") link = parseGitHubIssueUrl(parsed, true);
    else if (scope.tracker === "gitlab") link = parseGitLabIssueUrl(parsed, true);
    else if (scope.tracker === "forgejo" || scope.tracker === "gitea") {
      link = parseForgejoIssueUrl(parsed, scope.tracker, true);
    }
    if (link) return { driver: scope.driver, link };
  }
  return null;
}
