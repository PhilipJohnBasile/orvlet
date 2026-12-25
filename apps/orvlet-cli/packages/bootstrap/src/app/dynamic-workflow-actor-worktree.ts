// Worktrees for isolated dynamic-workflow actors (specs/worktrees.md, "Dynamic workflow actors"):
// created by the owning Host through the same port as the legacy script workflows' agents.
import { stat } from "node:fs/promises";
import type { WorkflowWorktreePort } from "./types.js";
import type { DynamicWorkflowActorWorktreePort } from "./dynamic-workflow-run-service.js";

export function createDynamicWorkflowActorWorktreePort(
  port: WorkflowWorktreePort,
  sessionId: string,
): DynamicWorkflowActorWorktreePort {
  return {
    async create(input) {
      const created = await port.createWorktree({
        sessionId,
        ...(input.label ? { label: input.label } : {}),
      });
      return { path: created.worktreePath, branch: created.branch, baseCommit: created.baseCommit };
    },
    async exists(path) {
      try {
        return (await stat(path)).isDirectory();
      } catch {
        return false;
      }
    },
  };
}
