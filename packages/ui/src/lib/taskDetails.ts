// Thread details card helpers (row 3196; specs/sidebar-organization.md, "Hover cards"). Pure.
import { TASK_DETAILS_ROWS, type TaskDetailsRow } from "@orvlet/shared/appearance-preferences";

export type { TaskDetailsRow };
export { TASK_DETAILS_ROWS };

export const TASK_DETAILS_ROW_LABELS: Record<TaskDetailsRow, string> = {
  status: "Status",
  model: "Model",
  branch: "Branch",
  pullRequests: "Pull requests",
  changes: "Changes",
  usage: "Usage",
  servers: "Local servers",
  relationships: "Related tasks",
  project: "Project",
  updated: "Updated",
};

export function isTaskDetailsRowVisible(hidden: readonly TaskDetailsRow[], row: TaskDetailsRow): boolean {
  return !hidden.includes(row);
}

export function hideTaskDetailsRow(hidden: readonly TaskDetailsRow[], row: TaskDetailsRow): TaskDetailsRow[] {
  return TASK_DETAILS_ROWS.filter((candidate) => candidate === row || hidden.includes(candidate));
}

export function showTaskDetailsRow(hidden: readonly TaskDetailsRow[], row: TaskDetailsRow): TaskDetailsRow[] {
  return hidden.filter((candidate) => candidate !== row);
}

/** "12.3k in · 4.5k out", or null when the task has no recorded tokens. */
export function formatTaskUsage(activity: { inputTokens: number; outputTokens: number } | undefined): string | null {
  if (!activity || activity.inputTokens + activity.outputTokens === 0) return null;
  const short = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  return `${short(activity.inputTokens)} in · ${short(activity.outputTokens)} out`;
}

export interface TaskRelation {
  kind: "forked-from" | "parent" | "side-chat";
  taskId: string;
  title: string;
}

/** Forked-from and parent come from the task's own meta; side chats are tasks in the live index whose parent is it. */
export function taskRelations(
  task: { taskId: string; forkedFromTaskId?: string; parentTaskId?: string },
  sessions: readonly { sessionId: string; title: string; parentSessionId?: string }[],
): TaskRelation[] {
  const title = (id: string) => sessions.find((session) => session.sessionId === id)?.title || id.slice(0, 8);
  const relations: TaskRelation[] = [];
  if (task.forkedFromTaskId) relations.push({ kind: "forked-from", taskId: task.forkedFromTaskId, title: title(task.forkedFromTaskId) });
  if (task.parentTaskId) relations.push({ kind: "parent", taskId: task.parentTaskId, title: title(task.parentTaskId) });
  for (const session of sessions) if (session.parentSessionId === task.taskId) relations.push({ kind: "side-chat", taskId: session.sessionId, title: session.title });
  return relations.slice(0, 8);
}

export const TASK_RELATION_LABEL: Record<TaskRelation["kind"], string> = { "forked-from": "Forked from", parent: "Parent", "side-chat": "Side chat" };
