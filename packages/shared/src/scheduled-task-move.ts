// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Move a scheduled task (automation) to another thread with back-links
// (specs/composer-and-thread-ergonomics.md).

const MAX_TASK_ID_LENGTH = 256;

export interface ScheduledTaskThreadMoveInput {
  currentTargetTaskId?: string | null;
  nextTargetTaskId: string | null;
  hasRunnerTarget?: boolean;
  hasAgentProfile?: boolean;
  isIdle?: boolean;
  hasExtraProjects?: boolean;
  hasBaseBranch?: boolean;
}

export type ScheduledTaskThreadMoveResult =
  | {
      ok: true;
      nextTargetTaskId: string | null;
      changed: boolean;
      previousTargetTaskId: string | null;
    }
  | {
      ok: false;
      error: string;
    };

export interface ScheduledTaskBackLink {
  previousTargetTaskId: string;
  movedAt?: number;
}

export function validateScheduledTaskTargetMove(
  input: ScheduledTaskThreadMoveInput,
): ScheduledTaskThreadMoveResult {
  const current = input.currentTargetTaskId?.trim() || null;

  if (input.nextTargetTaskId === null) {
    return {
      ok: true,
      nextTargetTaskId: null,
      changed: current !== null,
      previousTargetTaskId: current,
    };
  }

  const trimmed = input.nextTargetTaskId.trim();
  if (!trimmed) {
    return {
      ok: false,
      error: "Target thread ID cannot be empty. Pass null to detach this scheduled task from a thread.",
    };
  }
  if (trimmed.length > MAX_TASK_ID_LENGTH) {
    return {
      ok: false,
      error: "Target thread ID is too long.",
    };
  }
  if (input.hasRunnerTarget) {
    return {
      ok: false,
      error: "A scheduled task that runs on a remote runner cannot be moved to a thread.",
    };
  }
  if (input.isIdle) {
    return {
      ok: false,
      error: "An idle-time scheduled task cannot be bound to a thread.",
    };
  }
  if (input.hasAgentProfile) {
    return {
      ok: false,
      error: "A scheduled task with a dedicated agent profile cannot be moved to another thread.",
    };
  }
  if (input.hasExtraProjects) {
    return {
      ok: false,
      error: "Remove extra projects before moving this scheduled task onto a single thread.",
    };
  }
  if (input.hasBaseBranch) {
    return {
      ok: false,
      error: "Clear the base branch before moving this scheduled task onto an existing thread.",
    };
  }

  const changed = trimmed !== current;
  return {
    ok: true,
    nextTargetTaskId: trimmed,
    changed,
    previousTargetTaskId: changed ? current : null,
  };
}

export function describeScheduledTaskBackLink(automation: {
  targetTaskId?: string | null;
  previousTargetTaskId?: string | null;
  targetTaskMovedAt?: number;
}): ScheduledTaskBackLink | null {
  const previous = automation.previousTargetTaskId?.trim();
  if (!previous) return null;
  const current = automation.targetTaskId?.trim() || null;
  if (previous === current) return null;
  return {
    previousTargetTaskId: previous,
    ...(typeof automation.targetTaskMovedAt === "number" && Number.isFinite(automation.targetTaskMovedAt)
      ? { movedAt: automation.targetTaskMovedAt }
      : {}),
  };
}
