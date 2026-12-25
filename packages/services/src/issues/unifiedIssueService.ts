// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Unified Multi-Tracker Issue Service (specs/unified-issues-hub.md):
// coordinates tracker drivers, fork+upstream scope resolution, strict `requireWritable` protection,
// standalone Linear project bindings, and bidirectional thread↔issue persistence.
import type { ForgeKind } from "@orvlet/shared";
import {
  issueCommentInputSchema,
  issueCreateInputSchema,
  issueProjectWorkspaceKey,
  issueListInputSchema,
  issueRefSchema,
  issueSetStateInputSchema,
  issueUpdateInputSchema,
  threadIssueLinkKeySchema,
  type IssueCreateResult,
  type IssueDetail,
  type IssueListResult,
  type IssueProjectDescriptor,
  type ThreadIssueLink,
  type ThreadIssueLinkKey,
} from "@orvlet/shared/unified-issues";
import type { GitCommandProvider } from "../git/providers/gitCommandProvider.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import {
  listIssuesAcrossScopes,
  normalizeIssueError,
  projectScopeAcrossProjects,
  resolveIssueUrlAcrossScopes,
  toIssueDetail,
} from "./issueListExecutor.js";
import type { IIssueService, LinkThreadIssueInput, UnlinkThreadIssueInput } from "./issues.js";
import {
  driverContextOf,
  requireProjectForRef,
  requireWritableProjectForRef,
  type ScopeResolutionDeps,
} from "./issueScopeResolution.js";
import type { IssueTrackerRegistry } from "./issueTrackerRegistry.js";
import { IssueServiceError } from "./issueTrackerTypes.js";
import {
  createFileProjectTrackerBindingsStore,
  createFileThreadIssuesStore,
  type ProjectTrackerBindingsStore,
  type ThreadIssuesStore,
} from "./threadIssuesStore.js";

const logger = createServiceLogger("issues");

export interface UnifiedIssueServiceDeps {
  registry: IssueTrackerRegistry;
  /** Default project list provider when callers omit explicit `projects`. */
  listProjects?: () => Promise<readonly IssueProjectDescriptor[]>;
  git?: Pick<GitCommandProvider, "run">;
  hostKindFor?: (host: string) => Promise<ForgeKind | null>;
  bindings?: ProjectTrackerBindingsStore;
  threadIssues?: ThreadIssuesStore;
  dataRoot?: () => string;
  now?: () => number;
}

function pickScopeRef(raw: { projectId: string; tracker: string; host?: string; scope: string }) {
  return {
    projectId: raw.projectId,
    tracker: raw.tracker,
    ...(raw.host !== undefined ? { host: raw.host } : {}),
    scope: raw.scope,
  };
}

function pickIssueRef(raw: { projectId: string; tracker: string; host?: string; scope: string; key: string }) {
  return { ...pickScopeRef(raw), key: raw.key };
}

export function createUnifiedIssueService(deps: UnifiedIssueServiceDeps): IIssueService {
  const now = deps.now ?? Date.now;
  const bindings =
    deps.bindings ?? createFileProjectTrackerBindingsStore({ ...(deps.dataRoot ? { dataRoot: deps.dataRoot } : {}), now });
  const threadIssues =
    deps.threadIssues ?? createFileThreadIssuesStore(deps.dataRoot ? { dataRoot: deps.dataRoot } : {});
  const scopeDeps: ScopeResolutionDeps = {
    registry: deps.registry,
    bindings,
    ...(deps.git ? { git: deps.git } : {}),
    ...(deps.hostKindFor ? { hostKindFor: deps.hostKindFor } : {}),
  };

  async function projectsFor(
    explicit?: readonly IssueProjectDescriptor[],
    single?: IssueProjectDescriptor,
  ): Promise<readonly IssueProjectDescriptor[]> {
    if (explicit && explicit.length > 0) return explicit;
    if (single) return [single];
    return deps.listProjects ? await deps.listProjects() : [];
  }

  const service: IIssueService = {
    async list(rawInput): Promise<IssueListResult> {
      const input = issueListInputSchema.parse(rawInput ?? {});
      const allProjects = await projectsFor(input.projects);
      return listIssuesAcrossScopes(input, allProjects, scopeDeps);
    },

    async detail(rawRef, singleProject): Promise<IssueDetail> {
      const ref = issueRefSchema.parse(pickIssueRef(rawRef));
      const list = await projectsFor(undefined, singleProject);
      const resolved = await requireProjectForRef(ref, list, scopeDeps);
      try {
        const issue = await resolved.driver.getIssue({ ...driverContextOf(resolved), key: ref.key });
        return toIssueDetail(resolved, issue);
      } catch (error) {
        throw normalizeIssueError("detail", error);
      }
    },

    async comments(input, singleProject) {
      const ref = issueRefSchema.parse(pickIssueRef(input));
      const list = await projectsFor(undefined, singleProject);
      const resolved = await requireProjectForRef(ref, list, scopeDeps);
      try {
        return await resolved.driver.getComments({
          ...driverContextOf(resolved),
          key: ref.key,
          ...(input.cursor ? { cursor: input.cursor } : {}),
        });
      } catch (error) {
        throw normalizeIssueError("comments", error);
      }
    },

    async create(rawInput, singleProject): Promise<IssueCreateResult> {
      const input = issueCreateInputSchema.parse({
        ...pickScopeRef(rawInput),
        title: rawInput.title,
        ...(rawInput.body !== undefined ? { body: rawInput.body } : {}),
        ...(rawInput.labels !== undefined ? { labels: rawInput.labels } : {}),
        ...(rawInput.assignees !== undefined ? { assignees: rawInput.assignees } : {}),
      });
      const list = await projectsFor(undefined, singleProject);
      const resolved = await requireWritableProjectForRef(input, "create", list, scopeDeps);
      if (!resolved.driver.create || !resolved.driver.capabilities.create) {
        throw new IssueServiceError({
          code: "unsupported",
          operation: "create",
          tracker: resolved.tracker,
          message: "This tracker does not support creating issues.",
        });
      }
      try {
        const created = await resolved.driver.create({
          ...driverContextOf(resolved),
          title: input.title,
          body: input.body,
          labels: input.labels,
          assignees: input.assignees,
        });
        logger.info(undefined, "Created issue", { tracker: resolved.tracker, scope: resolved.scope, key: created.key });
        return {
          projectId: resolved.project.projectId,
          tracker: resolved.tracker,
          host: resolved.host,
          scope: resolved.scope,
          key: created.key,
          displayKey: created.displayKey,
          url: created.url,
        };
      } catch (error) {
        throw normalizeIssueError("create", error);
      }
    },

    async comment(rawInput, singleProject): Promise<void> {
      const input = issueCommentInputSchema.parse({ ...pickIssueRef(rawInput), body: rawInput.body });
      const list = await projectsFor(undefined, singleProject);
      const resolved = await requireWritableProjectForRef(input, "comment", list, scopeDeps);
      if (!resolved.driver.comment || !resolved.driver.capabilities.comment) {
        throw new IssueServiceError({
          code: "unsupported",
          operation: "comment",
          tracker: resolved.tracker,
          message: "This tracker does not support comments.",
        });
      }
      try {
        await resolved.driver.comment({ ...driverContextOf(resolved), key: input.key, body: input.body });
      } catch (error) {
        throw normalizeIssueError("comment", error);
      }
    },

    async setState(rawInput, singleProject): Promise<void> {
      const input = issueSetStateInputSchema.parse({ ...pickIssueRef(rawInput), state: rawInput.state });
      const list = await projectsFor(undefined, singleProject);
      const resolved = await requireWritableProjectForRef(input, "setState", list, scopeDeps);
      if (!resolved.driver.setState) {
        throw new IssueServiceError({
          code: "unsupported",
          operation: "setState",
          tracker: resolved.tracker,
          message: "This tracker does not support changing issue states.",
        });
      }
      try {
        await resolved.driver.setState({ ...driverContextOf(resolved), key: input.key, state: input.state });
      } catch (error) {
        throw normalizeIssueError("setState", error);
      }
    },

    async update(rawInput, singleProject): Promise<void> {
      const input = issueUpdateInputSchema.parse({
        ...pickIssueRef(rawInput),
        ...(rawInput.title !== undefined ? { title: rawInput.title } : {}),
        ...(rawInput.body !== undefined ? { body: rawInput.body } : {}),
        ...(rawInput.labels !== undefined ? { labels: rawInput.labels } : {}),
        ...(rawInput.assignees !== undefined ? { assignees: rawInput.assignees } : {}),
      });
      if (input.title === undefined && input.body === undefined && input.labels === undefined && input.assignees === undefined) {
        throw new IssueServiceError({ code: "invalid", operation: "update", message: "Nothing to change." });
      }
      const list = await projectsFor(undefined, singleProject);
      const resolved = await requireWritableProjectForRef(input, "update", list, scopeDeps);
      if (!resolved.driver.update) {
        throw new IssueServiceError({
          code: "unsupported",
          operation: "update",
          tracker: resolved.tracker,
          message: "This tracker does not support editing issues.",
        });
      }
      try {
        await resolved.driver.update({
          ...driverContextOf(resolved),
          key: input.key,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.body !== undefined ? { body: input.body } : {}),
          ...(input.labels !== undefined ? { labels: input.labels } : {}),
          ...(input.assignees !== undefined ? { assignees: input.assignees } : {}),
        });
      } catch (error) {
        throw normalizeIssueError("update", error);
      }
    },

    async resolveUrl(url, preferredProjectId, explicitProjects) {
      return resolveIssueUrlAcrossScopes(url, await projectsFor(explicitProjects), scopeDeps, preferredProjectId);
    },

    async projectScope(projectId, singleProject, createTarget) {
      return projectScopeAcrossProjects(projectId, await projectsFor(undefined, singleProject), scopeDeps, createTarget);
    },

    async linkIssue(input: LinkThreadIssueInput, explicitProjects) {
      const list = await projectsFor(explicitProjects);
      let detail: IssueDetail;
      if (input.url) {
        const resolved = await resolveIssueUrlAcrossScopes(input.url, list, scopeDeps, input.projectId);
        const matchProject = list.find((p) => p.projectId === resolved.projectId);
        detail = resolved.issue ?? (await service.detail(resolved, matchProject));
      } else if (input.ref) {
        const matchProject = list.find((p) => p.projectId === input.ref!.projectId);
        detail = await service.detail(input.ref, matchProject);
      } else if (input.key && input.projectId) {
        const scope = await projectScopeAcrossProjects(input.projectId, list, scopeDeps);
        const matchProject = list.find((p) => p.projectId === scope.projectId);
        detail = await service.detail({ ...scope, key: input.key }, matchProject);
      } else {
        throw new IssueServiceError({
          code: "invalid",
          operation: "linkIssue",
          message: "Pass either url, ref, or key with projectId to link an issue.",
        });
      }

      const link: ThreadIssueLink = {
        projectId: detail.projectId,
        workspacePath: input.workspacePath,
        ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
        taskId: input.taskId,
        ...(input.taskTitle ? { taskTitle: input.taskTitle } : {}),
        tracker: detail.tracker,
        host: detail.host,
        scope: detail.scope,
        key: detail.key,
        url: detail.url,
        displayKey: detail.displayKey,
        title: detail.title,
        source: input.source ?? "manual",
        linkedAt: now(),
      };
      return threadIssues.link(link);
    },

    async unlinkIssue(input: UnlinkThreadIssueInput, explicitProjects) {
      const list = await projectsFor(explicitProjects);
      let key: ThreadIssueLinkKey;
      if (input.issueKey) {
        key = threadIssueLinkKeySchema.parse(input.issueKey);
      } else if (input.ref && input.ref.host) {
        key = threadIssueLinkKeySchema.parse({
          tracker: input.ref.tracker,
          host: input.ref.host,
          scope: input.ref.scope,
          key: input.ref.key,
        });
      } else if (input.url) {
        const resolved = await resolveIssueUrlAcrossScopes(input.url, list, scopeDeps, input.projectId);
        key = { tracker: resolved.tracker, host: resolved.host, scope: resolved.scope, key: resolved.key };
      } else if (input.key && input.projectId) {
        const scope = await projectScopeAcrossProjects(input.projectId, list, scopeDeps);
        key = { tracker: scope.tracker, host: scope.host, scope: scope.scope, key: input.key };
      } else {
        throw new IssueServiceError({
          code: "invalid",
          operation: "unlinkIssue",
          message: "Pass issueKey, url, or key with projectId to unlink an issue.",
        });
      }
      return threadIssues.unlink({
        workspacePath: input.workspacePath,
        ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
        taskId: input.taskId,
        key,
      });
    },

    listThreadIssues: (input) => threadIssues.listTaskIssues(input),
    listIssueThreads: (key) => threadIssues.listIssueThreads(threadIssueLinkKeySchema.parse(key)),
    listProjectBindings: () => bindings.list(),
    async setProjectBinding(input) {
      const project = input.workspacePath ? { workspacePath: input.workspacePath,
        ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
      } : (await projectsFor()).find((candidate) => candidate.projectId === input.projectId);
      return bindings.set(input.projectId, input.binding, project ? {
        workspaceKey: issueProjectWorkspaceKey(project),
        allowLegacy: !project.workspaceIdentity?.trim(),
      } : undefined);
    },
    supportedTrackers: async () => [...deps.registry.kinds],
  };

  return service;
}
