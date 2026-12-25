// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shared types of the plan-step engines (specs/auto-commit.md "Plan steps", specs/plan-step-review.md).
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";

export type PlanStepStatus = "pending" | "in_progress" | "completed";
export interface PlanStepInput {
  title: string;
  status: PlanStepStatus;
}
export interface PlanStepTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string;
}

/**
 * A plan step that finished, with the part of the repository that belongs to it (specs/plan-step-review.md).
 * `scope` is null when no window was recorded or the changes cannot be attributed to the step; `reason`
 * then says why. `paths` are repository-relative and cover the paths that changed inside the window
 * (including paths of commits made meanwhile); a diff of `baselineHead` against the working tree shows them.
 */
export interface FinishedPlanStep {
  target: PlanStepTarget;
  title: string;
  scope: { root: string; /** The project folder relative to the repository root ("" or ending in "/"). */ prefix: string; baselineHead: string; paths: string[] } | null;
  reason?: string;
}

export interface StepFlags {
  commit: boolean;
  review: boolean;
}

export function workspaceKeyOf(workspace: { workspacePath: string; workspaceIdentity?: string }): string {
  return workspace.workspaceIdentity?.trim() || workspace.workspacePath;
}

export function isLocal(workspace: { workspacePath: string; workspaceIdentity?: string }): boolean {
  const identity = workspace.workspaceIdentity?.trim();
  return !identity || (identity === workspace.workspacePath && !isRemoteWorkspaceIdentity(identity));
}

/** Titles can repeat; the n-th repeat gets its own key. */
export function stepKeys(steps: readonly PlanStepInput[]): string[] {
  const seen = new Map<string, number>();
  return steps.map((step) => {
    const count = (seen.get(step.title) ?? 0) + 1;
    seen.set(step.title, count);
    return `${step.title}\u0000${count}`;
  });
}

/** Paths (inside `scope`) of `git status --porcelain=v2 -z --no-renames` output. */
export function statusPaths(stdout: string, scope: string): string[] {
  const paths: string[] = [];
  for (const entry of stdout.split("\0")) {
    if (!entry) continue;
    const kind = entry[0];
    const path = kind === "1" ? entry.split(" ").slice(8).join(" ") : kind === "u" ? entry.split(" ").slice(10).join(" ") : kind === "?" ? entry.slice(2) : "";
    if (path && (!scope || path.startsWith(scope))) paths.push(path);
  }
  return paths;
}
