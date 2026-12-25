// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Window-side MCP bridge handler for the 8-tool Issue toolkit (specs/unified-issues-hub.md).
// Delegates to the Local Host's `IIssueService` using this window's open projects and task list.
import { useEffect, useRef } from "react";
import {
  mcpBridgeError,
  mcpBridgeParamsSchemas,
  type McpBridgeError,
  type McpBridgeWindowRequest,
} from "@orvlet/shared";
import type { IssueProjectDescriptor } from "@orvlet/shared/unified-issues";
import type { IIssueService } from "@orvlet/services";
import type { AgentManagerEntry, AgentManagerProjectInput } from "@/agent-manager/agentManagerModel.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { workspaceKeyOf } from "@/mcp-bridge/mcpBridgeProjection.js";

type Outcome = { ok: true; result: unknown } | { ok: false; error: McpBridgeError };

const fail = (code: Parameters<typeof mcpBridgeError>[0], message: string): Outcome => ({
  ok: false,
  error: mcpBridgeError(code, message),
});

export function isIssueBridgeWindowMethod(method: string): boolean {
  return method.startsWith("issues.");
}

function toIssueProjects(projects: readonly AgentManagerProjectInput[]): IssueProjectDescriptor[] {
  return projects
    .filter((project) => !project.isNoProject)
    .map((project) => ({
      projectId: workspaceKeyOf(project),
      projectTitle: project.label,
      workspacePath: project.workspacePath,
      ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
    }));
}

function mapIssueError(error: unknown): Outcome {
  const code = (error as { code?: string })?.code;
  const message = error instanceof Error ? error.message : "The issue request failed.";
  if (code === "read-only") return fail("refused", message);
  if (code === "not-found") return fail("not_found", message);
  if (code === "invalid") return fail("invalid_params", message);
  if (code === "unauthenticated" || code === "tool-missing" || code === "offline" || code === "unsupported") {
    return fail("unavailable", message);
  }
  return fail("internal", message);
}

export async function runIssueBridgeRequest(
  request: McpBridgeWindowRequest,
  issueService: IIssueService | undefined,
  projects: readonly AgentManagerProjectInput[],
  entries: ReadonlyMap<string, AgentManagerEntry>,
): Promise<Outcome> {
  if (!issueService) return fail("unavailable", "The unified issue service is not available on this host.");
  const descriptors = toIssueProjects(projects);
  const defaultProjectId = descriptors[0]?.projectId;

  try {
    switch (request.method) {
      case "issues.list": {
        const parsed = mcpBridgeParamsSchemas["issues.list"].safeParse(request.params);
        if (!parsed.success) return fail("invalid_params", "Invalid parameters.");
        const listed = await issueService.list({
          projects: descriptors,
          ...(parsed.data.projectId ? { projectId: parsed.data.projectId } : {}),
          state: parsed.data.state ?? "open",
          ...(parsed.data.query ? { query: parsed.data.query } : {}),
          ...(parsed.data.limit ? { limit: parsed.data.limit } : {}),
          ...(parsed.data.cursors ? { cursors: parsed.data.cursors } : {}),
        });
        return {
          ok: true,
          result: {
            issues: listed.entries.map((entry) => ({
              projectId: entry.projectId,
              tracker: entry.tracker,
              host: entry.host,
              scope: entry.scope,
              key: entry.key,
              url: entry.url,
              displayKey: entry.displayKey,
              title: entry.title,
              state: entry.state,
              author: entry.author?.login ?? null,
              assignees: entry.assignees.map((actor) => actor.login),
              labels: entry.labels.map((label) => label.name),
              updatedAt: entry.updatedAt,
              commentCount: entry.commentCount,
              writable: entry.writable,
            })),
            nextCursors: listed.nextCursors,
            errors: listed.errors.map((err) => ({ projectId: err.projectId, message: err.message })),
          },
        };
      }

      case "issues.read": {
        const parsed = mcpBridgeParamsSchemas["issues.read"].safeParse(request.params);
        if (!parsed.success) return fail("invalid_params", "Invalid parameters.");
        let detail;
        if (parsed.data.url) {
          const resolved = await issueService.resolveUrl(parsed.data.url, parsed.data.projectId ?? defaultProjectId, descriptors);
          const proj = descriptors.find((d) => d.projectId === resolved.projectId);
          detail = resolved.issue ?? (await issueService.detail(resolved, proj));
        } else {
          const projectId = parsed.data.projectId ?? defaultProjectId;
          if (!projectId) return fail("invalid_params", "Pass projectId or open a project in Orvlet.");
          const proj = descriptors.find((d) => d.projectId === projectId);
          const scope = await issueService.projectScope(
            projectId, proj, parsed.data.scope ? { scope: parsed.data.scope } : {},
          );
          detail = await issueService.detail({ ...scope, key: parsed.data.key! }, proj);
        }
        return {
          ok: true,
          result: {
            projectId: detail.projectId,
            tracker: detail.tracker,
            host: detail.host,
            scope: detail.scope,
            key: detail.key,
            url: detail.url,
            displayKey: detail.displayKey,
            title: detail.title,
            state: detail.state,
            writable: detail.writable,
            capabilities: detail.capabilities,
            states: detail.states,
            author: detail.author?.login ?? null,
            assignees: detail.assignees.map((a) => a.login),
            labels: detail.labels.map((l) => l.name),
            createdAt: detail.createdAt,
            updatedAt: detail.updatedAt,
            closedAt: detail.closedAt,
            body: detail.body,
            comments: detail.comments.map((c) => ({
              id: c.id,
              author: c.author?.login ?? null,
              body: c.body,
              createdAt: c.createdAt,
            })),
            commentsTruncated: detail.commentsTruncated,
            linkedPullRequests: detail.linkedPullRequests.map((pr) => ({
              url: pr.url,
              title: pr.title,
              state: pr.state,
              closesIssue: pr.closesIssue,
            })),
          },
        };
      }

      case "issues.create": {
        const parsed = mcpBridgeParamsSchemas["issues.create"].safeParse(request.params);
        if (!parsed.success) return fail("invalid_params", "Invalid parameters.");
        const projectId = parsed.data.projectId ?? defaultProjectId;
        if (!projectId) return fail("invalid_params", "Pass projectId or open a project in Orvlet.");
        const proj = descriptors.find((d) => d.projectId === projectId);
        const scope = await issueService.projectScope(
          projectId, proj, parsed.data.scope ? { scope: parsed.data.scope } : {},
        );
        const created = await issueService.create(
          {
            ...scope,
            title: parsed.data.title,
            body: parsed.data.body ?? "",
            labels: parsed.data.labels ?? [],
            assignees: parsed.data.assignees ?? [],
          },
          proj,
        );
        return { ok: true, result: created };
      }

      case "issues.comment": {
        const parsed = mcpBridgeParamsSchemas["issues.comment"].safeParse(request.params);
        if (!parsed.success) return fail("invalid_params", "Invalid parameters.");
        const target = await resolveWriteTarget(issueService, parsed.data, defaultProjectId, descriptors);
        const proj = descriptors.find((d) => d.projectId === target.projectId);
        await issueService.comment({ ...target.ref, body: parsed.data.body }, proj);
        return { ok: true, result: target.identity };
      }

      case "issues.setState": {
        const parsed = mcpBridgeParamsSchemas["issues.setState"].safeParse(request.params);
        if (!parsed.success) return fail("invalid_params", "Invalid parameters.");
        const target = await resolveWriteTarget(issueService, parsed.data, defaultProjectId, descriptors);
        const proj = descriptors.find((d) => d.projectId === target.projectId);
        await issueService.setState({ ...target.ref, state: parsed.data.state }, proj);
        return { ok: true, result: target.identity };
      }

      case "issues.link": {
        const parsed = mcpBridgeParamsSchemas["issues.link"].safeParse(request.params);
        if (!parsed.success) return fail("invalid_params", "Invalid parameters.");
        const thread = resolveThreadEntry(entries, parsed.data.threadId);
        if (!thread) return fail("not_found", "No open Orvlet window has this thread.");
        const ref = parsed.data.key && !parsed.data.url
          ? (await resolveWriteTarget(issueService, parsed.data, workspaceKeyOf(thread), descriptors)).ref
          : undefined;
        const result = await issueService.linkIssue(
          {
            workspacePath: thread.workspacePath,
            ...(thread.workspaceIdentity ? { workspaceIdentity: thread.workspaceIdentity } : {}),
            projectId: parsed.data.projectId ?? workspaceKeyOf(thread),
            taskId: thread.taskId,
            taskTitle: thread.title,
            ...(parsed.data.url ? { url: parsed.data.url } : {}),
            ...(ref ? { ref } : {}),
            source: "agent",
          },
          descriptors,
        );
        return {
          ok: true,
          result: {
            projectId: result.link.projectId,
            tracker: result.link.tracker,
            host: result.link.host,
            scope: result.link.scope,
            key: result.link.key,
            url: result.link.url,
            alreadyLinked: result.alreadyLinked,
          },
        };
      }

      case "issues.unlink": {
        const parsed = mcpBridgeParamsSchemas["issues.unlink"].safeParse(request.params);
        if (!parsed.success) return fail("invalid_params", "Invalid parameters.");
        const thread = resolveThreadEntry(entries, parsed.data.threadId);
        if (!thread) return fail("not_found", "No open Orvlet window has this thread.");
        const ref = parsed.data.key && !parsed.data.url
          ? (await resolveWriteTarget(issueService, parsed.data, workspaceKeyOf(thread), descriptors)).ref
          : undefined;
        const result = await issueService.unlinkIssue(
          {
            workspacePath: thread.workspacePath,
            ...(thread.workspaceIdentity ? { workspaceIdentity: thread.workspaceIdentity } : {}),
            projectId: parsed.data.projectId ?? workspaceKeyOf(thread),
            taskId: thread.taskId,
            ...(parsed.data.url ? { url: parsed.data.url } : {}),
            ...(ref ? { ref } : {}),
          },
          descriptors,
        );
        const identity = result.removed
          ? {
              projectId: result.removed.projectId,
              tracker: result.removed.tracker,
              host: result.removed.host,
              scope: result.removed.scope,
              key: result.removed.key,
              url: result.removed.url,
            }
          : await fallbackIdentity(issueService, parsed.data, workspaceKeyOf(thread), descriptors);
        return { ok: true, result: { ...identity, wasLinked: result.wasLinked } };
      }

      case "issues.listThread": {
        const parsed = mcpBridgeParamsSchemas["issues.listThread"].safeParse(request.params);
        if (!parsed.success) return fail("invalid_params", "Invalid parameters.");
        const thread = resolveThreadEntry(entries, parsed.data.threadId);
        if (!thread) return fail("not_found", "No open Orvlet window has this thread.");
        const links = await issueService.listThreadIssues({
          workspacePath: thread.workspacePath,
          ...(thread.workspaceIdentity ? { workspaceIdentity: thread.workspaceIdentity } : {}),
          taskId: thread.taskId,
        });
        return {
          ok: true,
          result: {
            issues: links.map((link) => ({
              projectId: link.projectId,
              tracker: link.tracker,
              host: link.host,
              scope: link.scope,
              key: link.key,
              url: link.url,
              source: link.source,
              displayKey: link.displayKey,
              title: link.title,
            })),
          },
        };
      }

      default:
        return fail("invalid_request", "Unsupported issue bridge method.");
    }
  } catch (error) {
    return mapIssueError(error);
  }
}

function resolveThreadEntry(
  entries: ReadonlyMap<string, AgentManagerEntry>,
  threadId: string | undefined,
): AgentManagerEntry | undefined {
  if (threadId) return entries.get(threadId);
  return entries.values().next().value;
}

async function resolveWriteTarget(
  issueService: IIssueService,
  input: { url?: string; key?: string; projectId?: string; scope?: string },
  defaultProjectId: string | undefined,
  descriptors: readonly IssueProjectDescriptor[],
) {
  if (input.url) {
    const resolved = await issueService.resolveUrl(input.url, input.projectId ?? defaultProjectId, descriptors);
    return {
      projectId: resolved.projectId,
      ref: {
        projectId: resolved.projectId,
        tracker: resolved.tracker,
        host: resolved.host,
        scope: resolved.scope,
        key: resolved.key,
      },
      identity: {
        projectId: resolved.projectId,
        tracker: resolved.tracker,
        host: resolved.host,
        scope: resolved.scope,
        key: resolved.key,
        url: resolved.url,
      },
    };
  }
  const projectId = input.projectId ?? defaultProjectId;
  if (!projectId) throw Object.assign(new Error("Pass projectId or open a project in Orvlet."), { code: "invalid" });
  const proj = descriptors.find((d) => d.projectId === projectId);
  const scope = await issueService.projectScope(projectId, proj, input.scope ? { scope: input.scope } : {});
  return {
    projectId: scope.projectId,
    ref: { ...scope, key: input.key! },
    identity: {
      projectId: scope.projectId,
      tracker: scope.tracker,
      host: scope.host,
      scope: scope.scope,
      key: input.key!,
    },
  };
}

async function fallbackIdentity(
  issueService: IIssueService,
  input: { url?: string; key?: string; projectId?: string; scope?: string },
  fallbackProjectId: string,
  descriptors: readonly IssueProjectDescriptor[],
) {
  const target = await resolveWriteTarget(issueService, input, fallbackProjectId, descriptors);
  return target.identity;
}

export function McpBridgeIssueRequest({
  request,
  projects,
  entries,
  respond,
}: {
  request: McpBridgeWindowRequest;
  projects: readonly AgentManagerProjectInput[];
  entries: ReadonlyMap<string, AgentManagerEntry>;
  respond(outcome: Outcome): void;
}) {
  const baseServices = useBaseWorkspaceServices();
  const latest = useRef({ projects, entries, baseServices, respond });
  latest.current = { projects, entries, baseServices, respond };
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void runIssueBridgeRequest(
      request,
      latest.current.baseServices.issueService,
      latest.current.projects,
      latest.current.entries,
    ).then(
      (outcome) => latest.current.respond(outcome),
      (error: unknown) => {
        logger.warn("[mcp-bridge] issue request failed", error);
        latest.current.respond(fail("internal", "Orvlet could not complete the issue request."));
      },
    );
  }, [request]);

  return null;
}
