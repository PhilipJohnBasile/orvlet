import type { OrvletTaskMeta } from "@orvlet/shared";
import type { TaskListRowActivity } from "@/v4/taskListRowActivity.js";

export function deriveTaskLeadingIndicator(
  task: OrvletTaskMeta,
  activity: TaskListRowActivity | null,
): "error" | "unread" | "loading" | "none" {
  if (activity?.phase === "error") {
    return "error";
  }

  // Search results or sessions-index may not have an activity sidecar yet.
  // This only returns a durability error; once a sessions-index exists, phase is the real-time authority.
  if (!activity && task.status === "error") {
    return "error";
  }

  // unread is a membership field in tasks-index; the blue dot must be read directly from the current
  // query-cache row; do not fall back to the old Zustand map, to avoid two unread authorities fighting each other.
  if (typeof task.unreadAt === "number") {
    return "unread";
  }

  if (activity?.phase === "prewarming" || activity?.phase === "running") {
    return "loading";
  }

  // persisted status=running It only indicates that the last time it was closed, not the final, does not mean new entry app It is still running in real time.
  // loading must be present runtime Clearly proof that otherwise the history list will not be completed the last time task Always showing the turn.
  return "none";
}

/**
 * Visually hidden text for state the row shows only as a dot or spinner, plus the triage selection
 * (specs/keyboard-navigation.md, "Screen readers"). Empty when there is nothing to say.
 */
export function formatTaskRowStateText(
  indicator: ReturnType<typeof deriveTaskLeadingIndicator>,
  selected: boolean,
  format: (id: string) => string,
): string {
  const parts: string[] = [];
  if (indicator === "loading") parts.push(format("a11y.taskRow.running"));
  else if (indicator === "unread") parts.push(format("a11y.taskRow.unread"));
  else if (indicator === "error") parts.push(format("a11y.taskRow.failed"));
  if (selected) parts.push(format("a11y.taskRow.selected"));
  return parts.join(", ");
}

export function formatTaskRelativeTime(
  timestamp: number,
  intl: {
    formatMessage: (desc: { id: string }, values?: Record<string, string>) => string;
  },
): string {
  const diff = Date.now() - timestamp;
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return intl.formatMessage({ id: "taskList.justNow" });
  if (minutes < 60) {
    return intl.formatMessage({ id: "taskList.minutesAgo" }, { minutes: String(minutes) });
  }

  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return intl.formatMessage({ id: "taskList.hoursAgo" }, { hours: String(hours) });
  }

  const days = Math.floor(hours / 24);
  return intl.formatMessage({ id: "taskList.daysAgo" }, { days: String(days) });
}
