// Host implementation of IWalkthroughService (specs/task-walkthrough.md): reads the task's persisted
// snapshot through the task service of this Host and runs the pure builder.
import { realpath } from "node:fs/promises";
import { buildTaskWalkthrough, type TaskWalkthrough } from "@orvlet/shared";
import type { IOrvletTaskService } from "#src/session/orvletTaskService.js";
import type { IWalkthroughService, TaskWalkthroughRequest } from "./walkthrough.js";

export type WalkthroughTaskPort = Pick<IOrvletTaskService, "getTaskSnapshot">;

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,200}$/u;

export class WalkthroughRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WalkthroughRequestError";
  }
}

function validate(request: TaskWalkthroughRequest): TaskWalkthroughRequest {
  if (!request || typeof request !== "object") throw new WalkthroughRequestError("The walkthrough request is not valid.");
  if (typeof request.workspacePath !== "string" || !request.workspacePath.trim()) {
    throw new WalkthroughRequestError("A project folder is required.");
  }
  if (typeof request.taskId !== "string" || !TASK_ID.test(request.taskId)) {
    throw new WalkthroughRequestError("The task id is not valid.");
  }
  if (request.scope !== "last-turn" && request.scope !== "task") {
    throw new WalkthroughRequestError("The walkthrough scope must be last-turn or task.");
  }
  const identity = typeof request.workspaceIdentity === "string" ? request.workspaceIdentity.trim() : "";
  return {
    workspacePath: request.workspacePath,
    ...(identity ? { workspaceIdentity: identity } : {}),
    taskId: request.taskId,
    scope: request.scope,
  };
}

export function createWalkthroughService(options: {
  tasks: WalkthroughTaskPort;
  now?: () => number;
  /** The task's scratch folder (specs/task-scratch.md); its edits are not counted as changed files. */
  scratchDirFor?: (workspaceKey: string, taskId: string) => string;
}): IWalkthroughService {
  const now = options.now ?? Date.now;
  return {
    async getWalkthrough(rawRequest): Promise<TaskWalkthrough> {
      const request = validate(rawRequest);
      const snapshot = await options.tasks.getTaskSnapshot({
        taskId: request.taskId,
        workspacePath: request.workspacePath,
        ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
        clientMode: "desktop-continuous",
      });
      if (!snapshot) throw new WalkthroughRequestError("This task has no recorded history on its host.");
      const scratch = options.scratchDirFor?.(request.workspaceIdentity?.trim() || request.workspacePath, request.taskId);
      // Tool inputs may name the folder through a symlinked parent (/var → /private/var on macOS).
      const scratchDirs = scratch ? [scratch, await realpath(scratch).catch(() => scratch)] : undefined;
      return buildTaskWalkthrough({
        taskId: request.taskId,
        scope: request.scope,
        messages: snapshot.messages,
        // The runtime reports a turn kind only while a turn runs.
        inProgress: Boolean(snapshot.runtime?.activeTurnKind),
        ...(scratchDirs ? { scratchDirs } : {}),
        now: now(),
      });
    },
  };
}
