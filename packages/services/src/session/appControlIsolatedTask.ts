// Isolated tasks of app_start_task (specs/app-control-tools.md, "Isolated tasks").
import { randomUUID } from "node:crypto";
import { isRemoteWorkspaceIdentity, type OrvletAppControlResponse, type OrvletWorkspaceRef, type TraceId } from "@orvlet/shared";
import type { AppControlTaskService } from "#src/session/appControlHost.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A new task in a new throwaway worktree (specs/app-control-tools.md, "Isolated tasks"): the
 * worktree is created from the project's HEAD on a new Orvlet branch, and the task runs there in
 * Ask before changes. The user applies it with Squash in the Git pane or removes it.
 */
export async function startIsolatedTask(
  deps: {
    tasks: AppControlTaskService;
    createWorktree?: (workspace: { workspacePath: string; workspaceIdentity?: string }, title: string) => Promise<{ worktreePath: string; branch: string }>;
  },
  workspace: OrvletWorkspaceRef,
  operation: { prompt: string; title?: string },
  project: string,
): Promise<OrvletAppControlResponse> {
  if (!deps.createWorktree) {
    return { ok: false, code: "refused", message: "Isolated tasks are not available on this Host." };
  }
  const identity = workspace.workspaceIdentity?.trim();
  // Any identity other than the folder itself may name a remote workspace; only plain local folders qualify.
  if (identity && (identity !== workspace.workspacePath || isRemoteWorkspaceIdentity(identity))) {
    return { ok: false, code: "refused", message: "Isolated tasks are available for local projects only." };
  }
  let created: { worktreePath: string; branch: string };
  try {
    created = await deps.createWorktree({ workspacePath: workspace.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) }, operation.title ?? "exploration");
  } catch (error) {
    return { ok: false, code: "failed", message: `The worktree could not be created: ${errorMessage(error)}` };
  }
  const service = deps.tasks;
  const isolatedScope = { workspacePath: created.worktreePath };
  let meta = await service.createTask({ ...isolatedScope, mode: "build", deferPersistenceUntilFirstPrompt: true });
  try {
    await service.sendPrompt({
      taskId: meta.taskId,
      traceId: randomUUID() as TraceId,
      content: operation.prompt,
      clientMode: "desktop-continuous",
    });
  } catch (error) {
    await service.deleteTask({ ...isolatedScope, taskId: meta.taskId }).catch(() => undefined);
    return {
      ok: false,
      code: "failed",
      message: `The worktree ${created.worktreePath} was created, but the new task could not receive its first message: ${errorMessage(error)}. Remove the worktree from the Git pane if it is not needed.`,
    };
  }
  if (operation.title) meta = await service.renameTask({ ...isolatedScope, taskId: meta.taskId, title: operation.title });
  return {
    ok: true,
    project,
    message: `Started the task "${meta.title || meta.taskId}" (id ${meta.taskId}) in a new worktree of ${project} at ${created.worktreePath} on branch ${created.branch}. It runs in Ask before changes and does not touch this project folder. When it is done, the user reviews the branch and applies it from the Git pane (Worktrees → Apply → Squash, optionally removing the worktree), or removes it.`,
  };
}

