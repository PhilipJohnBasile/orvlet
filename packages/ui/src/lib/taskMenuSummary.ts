// The window's tasks for the Dock menu and the menu bar extra (specs/native-desktop-edges.md,
// "Task summary"). Derived from the live sessions indexes (waiting, running) and the task list
// cache (unread, recent), the same sources as the waiting-approvals indicator. Pure.
import {
  MAX_TASK_MENU_ENTRIES_PER_SECTION,
  toTaskMenuTitle,
  type TaskMenuEntry,
  type WindowTaskMenuSummary,
} from "@orvlet/shared";
import type { SessionSummary } from "@orvlet/shared/orvlet-protocol-v4";

export interface TaskMenuSessionInput {
  session: Pick<SessionSummary, "sessionId" | "title" | "phase" | "pendingInteraction" | "lastActivityAt">;
}

export interface TaskMenuTaskInput {
  taskId: string;
  title: string;
  updatedAt: number;
  unreadAt?: number;
}

function entries(
  items: ReadonlyArray<{ taskId: string; title: string }>,
  fallbackTitle: string,
): TaskMenuEntry[] {
  const seen = new Set<string>();
  const result: TaskMenuEntry[] = [];
  for (const item of items) {
    if (seen.has(item.taskId) || result.length >= MAX_TASK_MENU_ENTRIES_PER_SECTION) continue;
    seen.add(item.taskId);
    result.push({ taskId: item.taskId, title: toTaskMenuTitle(item.title, fallbackTitle) });
  }
  return result;
}

export function deriveWindowTaskMenuSummary(input: {
  sessions: readonly TaskMenuSessionInput["session"][];
  tasks: readonly TaskMenuTaskInput[];
  fallbackTitle: string;
}): WindowTaskMenuSummary {
  const titleById = new Map(input.tasks.map((task) => [task.taskId, task.title]));
  const titled = (session: TaskMenuSessionInput["session"]) => ({
    taskId: session.sessionId,
    title: titleById.get(session.sessionId)?.trim() || session.title,
  });
  const waiting = input.sessions
    .filter((session) => session.pendingInteraction)
    .toSorted((left, right) => left.lastActivityAt - right.lastActivityAt)
    .map(titled);
  const running = input.sessions
    .filter(
      (session) =>
        !session.pendingInteraction &&
        (session.phase === "running" || session.phase === "prewarming"),
    )
    .toSorted((left, right) => right.lastActivityAt - left.lastActivityAt)
    .map(titled);
  const unread = input.tasks
    .filter((task) => typeof task.unreadAt === "number")
    .toSorted((left, right) => (right.unreadAt ?? 0) - (left.unreadAt ?? 0));
  const recent = input.tasks.toSorted((left, right) => right.updatedAt - left.updatedAt);
  return {
    waiting: entries(waiting, input.fallbackTitle),
    running: entries(running, input.fallbackTitle),
    unread: entries(unread, input.fallbackTitle),
    recent: entries(recent, input.fallbackTitle),
  };
}
