import type { ProviderRateLimitSnapshot } from "./provider-rate-limits.js";

/**
 * Resume a task when a provider usage limit resets (row 3181; specs/resume-at-reset.md). Pure rules:
 * where the reset time comes from, what a stopped task offers, and how a stored continuation is added,
 * cancelled and found overdue. No timer, no storage and no network here.
 */

export const RESUME_AT_RESET_MAX_PENDING = 100;
/** A continuation more than this long overdue is dropped instead of run (the user has long moved on). */
export const RESUME_AT_RESET_MAX_OVERDUE_MS = 24 * 60 * 60 * 1000;

function parsedTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * The reset time the provider itself reported after a limit stop: its Retry-After instant, else the
 * soonest reset of a window with nothing remaining. Nothing is estimated; undefined when the provider
 * reported none (the task then offers a manual Resume).
 */
export function limitResetAtMs(snapshot: ProviderRateLimitSnapshot | undefined, nowMs: number): number | undefined {
  if (!snapshot) return undefined;
  const candidates: number[] = [];
  const retryAfter = parsedTime(snapshot.retryAfterAt);
  if (retryAfter !== undefined) candidates.push(retryAfter);
  for (const window of snapshot.windows) {
    const resetAt = parsedTime(window.resetAt);
    if (resetAt !== undefined && window.remaining === 0) candidates.push(resetAt);
  }
  const future = candidates.filter((time) => time > nowMs);
  return future.length > 0 ? Math.min(...future) : undefined;
}

export type ResumeOffer = { mode: "at-reset"; resumeAt: number; scheduleAutomatically: boolean } | { mode: "manual" };

/** What a task that stopped on a usage limit offers. `scheduleAutomatically` is the setting that makes it the default. */
export function planResumeOffer(input: { stoppedOnLimit: boolean; resetAtMs: number | undefined; nowMs: number; autoResumeDefault: boolean }): ResumeOffer | null {
  if (!input.stoppedOnLimit) return null;
  if (input.resetAtMs === undefined || input.resetAtMs <= input.nowMs) return { mode: "manual" };
  return { mode: "at-reset", resumeAt: input.resetAtMs, scheduleAutomatically: input.autoResumeDefault };
}

export interface ScheduledResume {
  /** `workspaceIdentity?.trim() || workspacePath` and the task id: a path alone is not an identity. */
  workspaceKey: string;
  taskId: string;
  resumeAt: number;
  createdAt: number;
  /** The folder to resume in and its identity; absent for an older stored record that kept only the key. */
  workspacePath?: string;
  workspaceIdentity?: string;
}

export type ResumeCancelReason = "stop" | "send" | "archive" | "settle" | "cancel";

const sameTask = (a: Pick<ScheduledResume, "workspaceKey" | "taskId">, b: Pick<ScheduledResume, "workspaceKey" | "taskId">) =>
  a.workspaceKey === b.workspaceKey && a.taskId === b.taskId;

/** Stores a continuation; a task has at most one (the newest replaces it). */
export function addScheduledResume(list: readonly ScheduledResume[], entry: ScheduledResume): ScheduledResume[] {
  return [...list.filter((existing) => !sameTask(existing, entry)), entry]
    .sort((a, b) => a.resumeAt - b.resumeAt)
    .slice(0, RESUME_AT_RESET_MAX_PENDING);
}

/** The user stopped, sent, archived or settled the task, or pressed Cancel: its continuation is dropped. */
export function cancelScheduledResume(list: readonly ScheduledResume[], task: Pick<ScheduledResume, "workspaceKey" | "taskId">, _reason: ResumeCancelReason): ScheduledResume[] {
  return list.filter((existing) => !sameTask(existing, task));
}

/** Continuations due now, oldest first; overdue ones (the app was closed) are still due, up to a day late. */
export function dueScheduledResumes(list: readonly ScheduledResume[], nowMs: number): { due: ScheduledResume[]; dropped: ScheduledResume[]; waiting: ScheduledResume[] } {
  const due: ScheduledResume[] = [];
  const dropped: ScheduledResume[] = [];
  const waiting: ScheduledResume[] = [];
  for (const entry of [...list].sort((a, b) => a.resumeAt - b.resumeAt)) {
    if (entry.resumeAt > nowMs) waiting.push(entry);
    else if (nowMs - entry.resumeAt > RESUME_AT_RESET_MAX_OVERDUE_MS) dropped.push(entry);
    else due.push(entry);
  }
  return { due, dropped, waiting };
}
