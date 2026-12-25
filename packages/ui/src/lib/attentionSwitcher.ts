// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Attention switcher (specs/attention-switcher.md): the tasks that need the user, grouped by project.
// Pure: callers pass the task rows they already read; nothing here touches storage or the network.
import type { OrvletTaskMeta } from "@orvlet/shared";
import { isTaskMarkedCompleted } from "@/lib/taskAttentionNavigation.js";
import { resolveTaskAttentionLevel } from "@/sidebar-tasks/taskAttention.js";
import { buildTaskEntityKey } from "@/lib/taskQueryCache.js";
import { isTaskListRowActive } from "@/v4/taskListRowActivity.js";

export type AttentionSwitcherLevel = "needs-input" | "error" | "unread" | "running";

export const ATTENTION_SWITCHER_LEVELS: readonly AttentionSwitcherLevel[] = [
  "needs-input",
  "error",
  "unread",
  "running",
];

/** Session id the batched notification carries so a click opens the switcher (specs/attention-switcher.md). */
export const ATTENTION_SWITCHER_NOTIFICATION_TASK_ID = "orvlet:attention-switcher";

/** A task waiting on the user this long (minutes) is STUCK (row 2904). */
export const STUCK_WAITING_MINUTES = 30;
/** A task that has run this long (minutes) with no update is flagged as held too long (row 2904). */
export const STALE_RUNNING_MINUTES = 240;

export interface StuckNote {
  kind: "stuck" | "held";
  minutes: number;
  /** One line: what is stuck and what would unblock it. */
  text: string;
}

export function formatStuckDuration(minutes: number): string {
  if (minutes < 120) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h${minutes % 60 >= 30 ? " 30 min" : ""}`;
}

/** The one-line note for a task that has waited on the user, or run without any update, for too long. */
export function resolveStuckNote(level: AttentionSwitcherLevel, updatedAt: number, now: number): StuckNote | null {
  const minutes = Math.floor((now - updatedAt) / 60_000);
  if (level === "needs-input" && minutes >= STUCK_WAITING_MINUTES) {
    return { kind: "stuck", minutes, text: `STUCK ${formatStuckDuration(minutes)}: waiting for you. Approve, deny or answer to unblock it.` };
  }
  if (level === "running" && minutes >= STALE_RUNNING_MINUTES) {
    return { kind: "held", minutes, text: `Held ${formatStuckDuration(minutes)}: running with no update. Open it to check, or stop it to free what it holds.` };
  }
  return null;
}

export interface AttentionSwitcherTask {
  /** Task entity key `<workspace key>::<taskId>`; a remote task never merges with a local one. */
  key: string;
  taskId: string;
  title: string;
  workspacePath: string;
  workspaceIdentity?: string;
  level: AttentionSwitcherLevel;
  updatedAt: number;
  /** Set when the task has waited on the user, or run silently, past its limit. */
  stuck?: StuckNote;
}

export interface AttentionSwitcherGroup {
  /** Workspace identity (or path) of the project. */
  projectKey: string;
  projectLabel: string;
  tasks: AttentionSwitcherTask[];
}

const LEVEL_RANK: Record<AttentionSwitcherLevel, number> = {
  "needs-input": 0,
  error: 1,
  unread: 2,
  running: 3,
};

/** The level a task has in the switcher, or null when it is not listed. */
export function resolveAttentionSwitcherLevel(task: OrvletTaskMeta): AttentionSwitcherLevel | null {
  if ((task as { archived?: boolean }).archived === true) return null;
  if (isTaskMarkedCompleted(task)) return null;
  const level = resolveTaskAttentionLevel(task);
  if (level === "waiting") return "needs-input";
  if (level === "error") return "error";
  if (level === "unread") return "unread";
  return isTaskListRowActive(task) ? "running" : null;
}

function projectKeyOf(task: { workspacePath: string; workspaceIdentity?: string }): string {
  return task.workspaceIdentity?.trim() || task.workspacePath;
}

/**
 * Lists the tasks that need input, failed, have an unseen result or still run, grouped by project.
 * Groups sort by their most urgent task, then label; tasks inside a group by level, then oldest
 * activity first among tasks needing the user and newest first among running ones.
 */
export function buildAttentionSwitcherGroups(
  tasks: Iterable<OrvletTaskMeta>,
  options: { projectLabel: (task: OrvletTaskMeta) => string; query?: string; now?: number },
): AttentionSwitcherGroup[] {
  const query = options.query?.trim().toLowerCase() ?? "";
  const byKey = new Map<string, { task: OrvletTaskMeta; item: AttentionSwitcherTask }>();
  for (const task of tasks) {
    const level = resolveAttentionSwitcherLevel(task);
    if (!level) continue;
    const key = buildTaskEntityKey(task);
    if (byKey.has(key)) continue;
    byKey.set(key, {
      task,
      item: {
        key,
        taskId: task.taskId,
        title: task.title,
        workspacePath: task.workspacePath,
        ...(task.workspaceIdentity?.trim() ? { workspaceIdentity: task.workspaceIdentity } : {}),
        level,
        updatedAt: task.updatedAt,
        ...(resolveStuckNote(level, task.updatedAt, options.now ?? Date.now()) ? { stuck: resolveStuckNote(level, task.updatedAt, options.now ?? Date.now())! } : {}),
      },
    });
  }
  const groups = new Map<string, AttentionSwitcherGroup>();
  for (const { task, item } of byKey.values()) {
    const label = options.projectLabel(task);
    if (query && !`${item.title} ${label}`.toLowerCase().includes(query)) continue;
    const projectKey = projectKeyOf(task);
    const group = groups.get(projectKey) ?? { projectKey, projectLabel: label, tasks: [] };
    group.tasks.push(item);
    groups.set(projectKey, group);
  }
  const compareTasks = (left: AttentionSwitcherTask, right: AttentionSwitcherTask): number =>
    LEVEL_RANK[left.level] - LEVEL_RANK[right.level] ||
    (left.level === "running" ? right.updatedAt - left.updatedAt : left.updatedAt - right.updatedAt) ||
    left.key.localeCompare(right.key);
  const result = [...groups.values()];
  for (const group of result) group.tasks.sort(compareTasks);
  result.sort(
    (left, right) =>
      LEVEL_RANK[left.tasks[0]!.level] - LEVEL_RANK[right.tasks[0]!.level] ||
      left.projectLabel.localeCompare(right.projectLabel) ||
      left.projectKey.localeCompare(right.projectKey),
  );
  return result;
}

/** The switcher's flat selection order: groups in order, tasks inside each. */
export function flattenAttentionSwitcherGroups(groups: readonly AttentionSwitcherGroup[]): AttentionSwitcherTask[] {
  return groups.flatMap((group) => group.tasks);
}

/** Count of tasks that need the user (input, failed or unread); running tasks do not count. */
export function countTasksNeedingAttention(groups: readonly AttentionSwitcherGroup[]): number {
  return flattenAttentionSwitcherGroups(groups).filter((task) => task.level !== "running").length;
}

/** Tasks that are stuck or held too long, oldest first: what the coordinator view lists first. */
export function listStuckTasks(groups: readonly AttentionSwitcherGroup[]): AttentionSwitcherTask[] {
  return flattenAttentionSwitcherGroups(groups)
    .filter((task) => task.stuck !== undefined)
    .sort((left, right) => (right.stuck?.minutes ?? 0) - (left.stuck?.minutes ?? 0));
}

/** "N tasks need your attention" for a batched notification. */
export function formatBatchedAttentionMessage(count: number): string {
  return `${count} tasks need your attention`;
}

export const ATTENTION_BATCH_WINDOW_MS = 1500;

type BatchedStatus = "completed" | "failed" | "permission_request" | "elicitation_request" | "feedback_update";

export interface AttentionBatchItem {
  taskId: string;
  status: BatchedStatus;
}

/** Statuses that mean "this task needs the user"; completed and feedback updates are not batched. */
export function isAttentionNotificationStatus(status: BatchedStatus): boolean {
  return status === "failed" || status === "permission_request" || status === "elicitation_request";
}

/**
 * Collects attention notifications raised while Orvlet is unfocused. After the hold, one task shows
 * its own notification; several show one batched notification. Timers and focus are injected.
 */
export function createAttentionNotificationBatcher<T extends AttentionBatchItem>(deps: {
  isFocused: () => boolean;
  setTimer: (callback: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  deliverSingle: (item: T) => void;
  deliverBatch: (count: number) => void;
  windowMs?: number;
}): { offer: (item: T) => boolean; flush: () => void } {
  let pending: T[] = [];
  let handle: unknown = null;
  const flush = () => {
    if (handle !== null) deps.clearTimer(handle);
    handle = null;
    const items = pending;
    pending = [];
    const distinct = new Set(items.map((item) => item.taskId));
    if (distinct.size >= 2) deps.deliverBatch(distinct.size);
    else for (const item of items) deps.deliverSingle(item);
  };
  return {
    /** True when the batcher took the item; false when the caller delivers it now. */
    offer(item) {
      if (!isAttentionNotificationStatus(item.status) || deps.isFocused()) return false;
      pending.push(item);
      // Sliding hold: each new task restarts the window, so tasks arriving close together batch.
      if (handle !== null) deps.clearTimer(handle);
      handle = deps.setTimer(flush, deps.windowMs ?? ATTENTION_BATCH_WINDOW_MS);
      return true;
    },
    flush,
  };
}
