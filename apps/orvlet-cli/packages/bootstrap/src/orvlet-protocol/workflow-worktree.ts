import { randomUUID } from "node:crypto";
import {
  orvletProtocolMethods,
  orvletWorkflowWorktreeResponseSchema,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import type { WorkflowWorktreePort } from "../app/types.js";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";

// Creating a worktree checks out the whole tree; large repositories need more than the default wait.
const WORKFLOW_WORKTREE_TIMEOUT_MS = 180_000;

/**
 * Asks the owning Host to create a managed worktree (specs/worktrees.md). The runtime never runs
 * Git for isolation itself: the Host owns the worktree root, metadata and cleanup.
 */
export function createWorkflowWorktreePort(
  context: OrvletProtocolAgentServerContext,
  workspace: OrvletWorkspaceRef,
): WorkflowWorktreePort {
  return {
    async createWorktree(input) {
      const result = await context.requestClient(
        orvletProtocolMethods.interactionRequestWorkflowWorktree,
        {
          requestId: `${input.sessionId}:workflow-worktree:${randomUUID()}`,
          sessionId: input.sessionId,
          workspace,
          ...(input.label ? { label: input.label.slice(0, 200) } : {}),
        },
        orvletWorkflowWorktreeResponseSchema,
        { signal: input.abortSignal, timeoutMs: WORKFLOW_WORKTREE_TIMEOUT_MS },
      );
      if (!result.ok) {
        throw new Error(`Could not create a worktree for the workflow agent: ${result.errorMessage}`);
      }
      return { worktreePath: result.worktreePath, branch: result.branch, baseCommit: result.baseCommit };
    },
  };
}
