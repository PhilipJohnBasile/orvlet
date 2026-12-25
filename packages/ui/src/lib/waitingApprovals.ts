import type { OrvletTaskMeta } from "@orvlet/shared";
import type { SessionSummary } from "@orvlet/shared/orvlet-protocol-v4";

/**
 * Tasks that are blocked on a tool approval, across every project shown in this window.
 *
 * The sidebar's per-row badge only helps when the row is visible; a task waiting in a collapsed
 * project, another group or behind Settings left the user with an OS notification and no visible
 * way to answer it. The global indicator uses this list to show "N tasks are waiting for your
 * approval" and to jump to the next one.
 */
export interface WaitingApprovalTask {
  taskId: string;
  title: string;
  workspacePath: string;
  workspaceIdentity?: string;
  interactionId: string;
  toolName?: string;
  updatedAt: number;
}

export type TaskLike = Pick<
  OrvletTaskMeta,
  "taskId" | "title" | "workspacePath" | "workspaceIdentity" | "pendingInteraction" | "updatedAt"
> & { archived?: boolean };

/** Oldest request first so "Open next" walks the queue in the order the requests arrived. */
export function collectWaitingApprovalTasks(tasks: Iterable<TaskLike>): WaitingApprovalTask[] {
  const byTask = new Map<string, WaitingApprovalTask>();
  for (const task of tasks) {
    const pending = task.pendingInteraction;
    if (!pending || pending.kind !== "permission" || task.archived === true) continue;
    const key = `${task.workspaceIdentity?.trim() || task.workspacePath}\u0000${task.taskId}`;
    if (byTask.has(key)) continue;
    byTask.set(key, {
      taskId: task.taskId,
      title: task.title,
      workspacePath: task.workspacePath,
      ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
      interactionId: pending.interactionId,
      ...(pending.toolName ? { toolName: pending.toolName } : {}),
      updatedAt: task.updatedAt,
    });
  }
  return [...byTask.values()].sort(
    (left, right) =>
      left.updatedAt - right.updatedAt || left.interactionId.localeCompare(right.interactionId),
  );
}

/** Sessions-index rows (live, per open project) in the shape collectWaitingApprovalTasks reads. */
export function tasksFromSessionsIndexes(
  indexes: ReadonlyArray<{
    workspacePath: string;
    workspaceIdentity?: string;
    sessions: readonly SessionSummary[];
  }>,
): TaskLike[] {
  return indexes.flatMap((index) =>
    index.sessions.map((session) => ({
      taskId: session.sessionId,
      title: session.title,
      workspacePath: index.workspacePath,
      ...(index.workspaceIdentity ? { workspaceIdentity: index.workspaceIdentity } : {}),
      ...(session.pendingInteraction ? { pendingInteraction: session.pendingInteraction } : {}),
      updatedAt: session.lastActivityAt,
    })),
  );
}

/**
 * The next waiting task to open. When the user is already looking at a waiting task, the next one
 * after it is returned (wrapping), so repeated clicks visit every waiting task.
 */
export function pickNextWaitingApproval(
  waiting: readonly WaitingApprovalTask[],
  activeTaskId: string | null | undefined,
): WaitingApprovalTask | null {
  if (waiting.length === 0) return null;
  const activeIndex = activeTaskId
    ? waiting.findIndex((task) => task.taskId === activeTaskId)
    : -1;
  if (activeIndex < 0) return waiting[0] ?? null;
  if (waiting.length === 1) return waiting[0] ?? null;
  return waiting[(activeIndex + 1) % waiting.length] ?? null;
}

export interface OpenTaskForApprovalRequest {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  /** The remote session that serves the task's workspace; absent for the local Host. */
  remoteSessionId?: string;
  /**
   * Open a local workspace tab for the task when the window has none (Settings > Bot > Activity
   * Open of a research run, whose workspace is the bot's own research folder; specs/dots.md).
   */
  openWorkspaceIfMissing?: boolean;
}

const OPEN_TASK_FOR_APPROVAL_EVENT = "orvlet:open-task-for-approval";

/**
 * Notification clicks arrive in the root, which has no task navigation of its own. The visible
 * workspace shell listens and opens the task through its normal selection path (leaving Settings,
 * Automations or the plugin store), where the permission panel takes keyboard focus.
 */
export function requestOpenTaskForApproval(request: OpenTaskForApprovalRequest): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_TASK_FOR_APPROVAL_EVENT, { detail: request }));
}

export function addOpenTaskForApprovalListener(
  listener: (request: OpenTaskForApprovalRequest) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    if (!detail || typeof detail !== "object") return;
    const candidate = detail as Partial<OpenTaskForApprovalRequest>;
    if (typeof candidate.taskId !== "string" || typeof candidate.workspacePath !== "string") return;
    listener({
      taskId: candidate.taskId,
      workspacePath: candidate.workspacePath,
      ...(typeof candidate.workspaceIdentity === "string" && candidate.workspaceIdentity
        ? { workspaceIdentity: candidate.workspaceIdentity }
        : {}),
      ...(typeof candidate.remoteSessionId === "string" && candidate.remoteSessionId
        ? { remoteSessionId: candidate.remoteSessionId }
        : {}),
      ...(candidate.openWorkspaceIfMissing === true ? { openWorkspaceIfMissing: true } : {}),
    });
  };
  window.addEventListener(OPEN_TASK_FOR_APPROVAL_EVENT, handler);
  return () => window.removeEventListener(OPEN_TASK_FOR_APPROVAL_EVENT, handler);
}
