// Project overview of what needs the user across a lead task's worker threads (ledger row 1837;
// specs/lead-worker-orchestration.md, "Project overview"). Pure: callers pass the worker tasks they
// already read (task index metadata merged with the live sessions index) and the project's watched
// pull requests.
import {
  derivePullRequestWatchStatus,
  PULL_REQUEST_WATCH_STATUS_LABEL,
  type OrvletTaskMeta,
  type PullRequestWatchStatus,
  type PullRequestWatchView,
  type TaskNotificationPayload,
} from "@orvlet/shared";

export type ProjectOverviewReason = "approval" | "blocked" | "pr-review";

export const PROJECT_OVERVIEW_REASON_LABEL: Record<ProjectOverviewReason, string> = {
  approval: "Waiting on approval",
  blocked: "Blocked",
  "pr-review": "PR to review",
};

/** Order the groups are shown in: what only the user can unblock first. */
export const PROJECT_OVERVIEW_REASONS: readonly ProjectOverviewReason[] = ["approval", "blocked", "pr-review"];

export type OverviewTaskLike = Pick<
  OrvletTaskMeta,
  "taskId" | "title" | "workspacePath" | "workspaceIdentity" | "parentTaskId" | "pendingInteraction" | "status" | "lastError" | "workerWorkflow" | "updatedAt"
> & { archived?: boolean; completedAt?: number };

export interface ProjectOverviewItem {
  taskId: string;
  title: string;
  workspacePath: string;
  workspaceIdentity?: string;
  reason: ProjectOverviewReason;
  /** One line saying what is needed. */
  detail: string;
  updatedAt: number;
}

export interface ProjectOverview {
  leadTaskId: string;
  /** Direct worker threads of the lead (not archived). */
  workerCount: number;
  items: ProjectOverviewItem[];
  groups: Record<ProjectOverviewReason, ProjectOverviewItem[]>;
}

/** A PR is "to review" while it is open and waiting for a person: not still failing for the agent to fix. */
const PR_REVIEW_STATUSES: readonly PullRequestWatchStatus[] = ["review-pending", "approved", "mergeable"];

function workspaceKeyOf(task: { workspacePath: string; workspaceIdentity?: string }): string {
  return task.workspaceIdentity?.trim() || task.workspacePath;
}

function reviewChangesPending(workflow: OverviewTaskLike["workerWorkflow"]): boolean {
  const records = workflow?.records ?? [];
  const review = records.find((record) => record.gate === "review");
  if (review?.result !== "changes_requested") return false;
  return !records.some((record) => record.gate === "fix");
}

/** The worker's reason to need the user, or null. A thread needing approval is never also "blocked". */
function reasonFor(task: OverviewTaskLike): { reason: ProjectOverviewReason; detail: string } | null {
  const pending = task.pendingInteraction;
  if (pending?.kind === "permission") {
    return { reason: "approval", detail: pending.toolName ? `Wants to use ${pending.toolName}` : "Asks for permission" };
  }
  if (pending?.kind === "userInput") return { reason: "blocked", detail: "Waiting for your answer" };
  if (task.status === "error") return { reason: "blocked", detail: task.lastError?.message?.trim() || "Stopped with an error" };
  if (reviewChangesPending(task.workerWorkflow)) return { reason: "blocked", detail: "Review asked for changes" };
  return null;
}

export function buildProjectOverview(params: {
  leadTaskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  tasks: readonly OverviewTaskLike[];
  watches: readonly PullRequestWatchView[];
}): ProjectOverview {
  const leadKey = workspaceKey(params);
  const workers = params.tasks.filter(
    (task) =>
      task.parentTaskId === params.leadTaskId &&
      task.taskId !== params.leadTaskId &&
      task.archived !== true &&
      workspaceKeyOf(task) === leadKey,
  );
  const watchesByTask = new Map<string, PullRequestWatchView>();
  for (const watch of params.watches) {
    if (workspaceKeyOf(watch) !== leadKey) continue;
    const existing = watchesByTask.get(watch.taskId);
    if (!existing || watch.updatedAt > existing.updatedAt) watchesByTask.set(watch.taskId, watch);
  }
  const items: ProjectOverviewItem[] = [];
  for (const task of workers) {
    const base = {
      taskId: task.taskId,
      title: task.title,
      workspacePath: task.workspacePath,
      ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
      updatedAt: task.updatedAt,
    };
    const need = reasonFor(task);
    if (need) {
      items.push({ ...base, ...need });
      continue;
    }
    const watch = watchesByTask.get(task.taskId);
    if (watch && watch.facts?.state === "open") {
      const status = derivePullRequestWatchStatus(watch.facts);
      if (PR_REVIEW_STATUSES.includes(status)) {
        items.push({ ...base, reason: "pr-review", detail: `PR #${watch.number} · ${PULL_REQUEST_WATCH_STATUS_LABEL[status]}` });
      }
    }
  }
  items.sort((left, right) => PROJECT_OVERVIEW_REASONS.indexOf(left.reason) - PROJECT_OVERVIEW_REASONS.indexOf(right.reason) || left.updatedAt - right.updatedAt || left.taskId.localeCompare(right.taskId));
  const groups: Record<ProjectOverviewReason, ProjectOverviewItem[]> = { approval: [], blocked: [], "pr-review": [] };
  for (const item of items) groups[item.reason].push(item);
  return { leadTaskId: params.leadTaskId, workerCount: workers.length, items, groups };
}

function workspaceKey(target: { workspacePath: string; workspaceIdentity?: string }): string {
  return workspaceKeyOf(target);
}

/** "2 waiting on approval, 1 blocked" for the project's notification. */
export function summarizeProjectOverview(overview: Pick<ProjectOverview, "groups">): string {
  const parts: string[] = [];
  const { approval, blocked } = overview.groups;
  const prs = overview.groups["pr-review"];
  if (approval.length > 0) parts.push(`${approval.length} waiting on approval`);
  if (blocked.length > 0) parts.push(`${blocked.length} blocked`);
  if (prs.length > 0) parts.push(`${prs.length} with a PR to review`);
  return parts.join(", ");
}

export interface ProjectNotificationContext {
  /** The lead task of a worker thread, or undefined when the task is not a worker. */
  leadOf(taskId: string): { taskId: string; title: string } | undefined;
  /** The current overview of that lead. */
  overviewOf(leadTaskId: string): ProjectOverview;
}

/**
 * The project's notifications replace the per-thread ones (ledger row 1837): a notification about a
 * worker thread becomes one notification about the lead, saying how many threads need the user and why.
 * Anything not about a worker is returned unchanged. The project notification keeps the thread's
 * status (an approval stays an approval request) and has its own request id, so the same set of
 * needs is recorded once.
 */
export function coalesceWorkerNotification(
  payload: TaskNotificationPayload,
  context: ProjectNotificationContext,
): TaskNotificationPayload {
  const lead = context.leadOf(payload.taskId);
  if (!lead) return payload;
  const overview = context.overviewOf(lead.taskId);
  const summary = summarizeProjectOverview(overview);
  const signature = overview.items.map((item) => `${item.taskId}:${item.reason}`).join("|");
  return {
    taskId: lead.taskId,
    status: payload.status,
    ...(payload.requestId ? { requestId: `project:${lead.taskId}:${signature || payload.requestId}` } : {}),
    title: lead.title.trim() ? `${lead.title.trim()}: ${overview.items.length === 1 ? "1 thread needs you" : `${overview.items.length} threads need you`}` : "Project needs you",
    body: summary || payload.body,
  };
}
