// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Phase 2b of the clean-pro climb (specs/clean-pro-ui.md, DESIGN.md "Status"): sidebar task status is a coloured
// word plus an icon with a live elapsed time, never a box. Pure: the elapsed clock lives in the component.
import type { TaskListRowActivity } from "@/v4/taskListRowActivity.js";

export type TaskRowStatusKind = "working" | "waiting" | "failed";

/** Which status word a row shows, or null when the row is idle, unread or finished. */
export function resolveTaskRowStatusKind(input: {
  leadingIndicator: "error" | "unread" | "loading" | "none";
  attention: { kind: "permission" | "userInput"; count: number } | null;
  activity?: Pick<TaskListRowActivity, "phase"> | null;
}): TaskRowStatusKind | null {
  if (input.attention) return "waiting";
  if (input.leadingIndicator === "error") return "failed";
  if (input.leadingIndicator === "loading") return "working";
  return null;
}

/** "12s", "3m", "1h 5m": compact elapsed time for a live status word. Negative input reads as "0s". */
export function formatTaskElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

/**
 * Elapsed time of a status since this window first saw it. The Host sends no per-turn start time, so a row
 * that mounts mid-run counts from its first sighting; `seen` expires an entry that stopped being rendered, so
 * a later run of the same kind restarts at zero.
 */
export interface TaskStatusClock {
  kind: TaskRowStatusKind;
  since: number;
  seen: number;
}

export const TASK_STATUS_CLOCK_STALE_MS = 30_000;

export function advanceTaskStatusClock(
  previous: TaskStatusClock | undefined,
  kind: TaskRowStatusKind,
  now: number,
): TaskStatusClock {
  if (!previous || previous.kind !== kind || now - previous.seen > TASK_STATUS_CLOCK_STALE_MS) {
    return { kind, since: now, seen: now };
  }
  return { kind, since: previous.since, seen: now };
}
