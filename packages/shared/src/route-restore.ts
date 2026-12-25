// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Decision rules for restoring a saved location or deep link to a task
// (specs/route-restore.md). A read that fails for a transient reason (timeout, disconnect) says
// nothing about whether the task exists, so the link is kept and retried on reconnect; only the
// host's explicit confirmation that the target is gone permits falling back to the workspace or
// project. Pure; browser-safe.

export interface RestoreTarget {
  /** Remote-aware workspace identity (`workspaceIdentity?.trim() || workspacePath`). */
  workspaceIdentity: string;
  /** The task, when the location names one. */
  taskId?: string;
  /** The project, when the workspace is unknown. */
  projectId?: string;
}

/** What reading the target returned. `absent` must come from the host itself, never from a transport error. */
export type RestoreReadResult =
  | { status: "found" }
  | { status: "absent" }
  | { status: "unavailable"; reason: "timeout" | "disconnected" | "error" };

export type RestoreDecision =
  | { action: "open"; target: RestoreTarget }
  | { action: "keep-and-retry"; target: RestoreTarget; retryOn: "reconnect" }
  | { action: "fallback"; to: "workspace" | "project"; target: RestoreTarget };

export function decideRouteRestore(target: RestoreTarget, read: RestoreReadResult, workspaceKnown: boolean): RestoreDecision {
  switch (read.status) {
    case "found":
      return { action: "open", target };
    case "unavailable":
      return { action: "keep-and-retry", target, retryOn: "reconnect" };
    case "absent": {
      // The task is confirmed gone: drop the task part, never the workspace identity.
      const fallbackTarget: RestoreTarget = { workspaceIdentity: target.workspaceIdentity, ...(target.projectId ? { projectId: target.projectId } : {}) };
      return { action: "fallback", to: workspaceKnown ? "workspace" : "project", target: fallbackTarget };
    }
  }
}

/** A failed read is `absent` only when the host answered with its not-found code. */
export function classifyRestoreError(error: unknown, notFoundCodes: readonly string[] = ["sessionNotFound", "taskNotFound", "not_found"]): RestoreReadResult {
  const text = error instanceof Error ? `${error.name} ${error.message}` : typeof error === "string" ? error : "";
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && notFoundCodes.includes(code)) return { status: "absent" };
  if (notFoundCodes.some((entry) => text.includes(entry))) return { status: "absent" };
  if (/timed? ?out|timeout|ETIMEDOUT/iu.test(text)) return { status: "unavailable", reason: "timeout" };
  if (/disconnect|connection (closed|lost)|ECONNRESET|socket|offline|not connected/iu.test(text)) return { status: "unavailable", reason: "disconnected" };
  return { status: "unavailable", reason: "error" };
}

/**
 * Keeps a pending restore and retries it each time the host reconnects. The pending target is
 * replaced by a newer navigation and cleared once opened or confirmed gone.
 */
export function createPendingRestore(attempt: (target: RestoreTarget) => Promise<RestoreDecision>) {
  let pending: RestoreTarget | null = null;
  let token = 0;
  const run = async (): Promise<RestoreDecision | null> => {
    const target = pending;
    if (!target) return null;
    const mine = token;
    const decision = await attempt(target);
    if (mine !== token) return null;
    if (decision.action !== "keep-and-retry") pending = null;
    return decision;
  };
  return {
    start(target: RestoreTarget): Promise<RestoreDecision | null> {
      pending = target;
      token += 1;
      return run();
    },
    onReconnect: run,
    cancel(): void {
      pending = null;
      token += 1;
    },
    get pending(): RestoreTarget | null {
      return pending;
    },
  };
}
