import type { SessionTaskType } from "@orvlet/contracts";

/**
 * Projection of session types for the task list on the left.
 *
 * The visibility list cannot replace a hierarchical query with `parent_id is null`: an explicit fork
 * of this type is the parent main task; after the CLI restarts, it is filtered as a cold-start seed. The visibility must be decided by taskType,
 * supporting dialogue, subagent and workflow children continued by their own dedicated projections.
 */
export const TASK_LIST_SESSION_TYPES = [
  "interactive",
  "fork",
  "workflow_parent",
] as const satisfies readonly SessionTaskType[];

const TASK_LIST_SESSION_TYPE_SET = new Set<SessionTaskType>(
  TASK_LIST_SESSION_TYPES,
);

export function isTaskListSessionType(
  taskType: SessionTaskType | undefined,
): boolean {
  return TASK_LIST_SESSION_TYPE_SET.has(taskType ?? "interactive");
}
