// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

export interface PlanStepState {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "completed";
  /** The step's change has been reviewed. */
  reviewed: boolean;
}

export interface PlanStepperInput {
  steps: readonly PlanStepState[];
  prNumber?: number;
  /** Paths with uncommitted changes that no step owns. */
  unownedChangedPaths: readonly string[];
}

export interface PlanStepperView {
  build: { done: number; total: number };
  review: { reviewed: number; total: number };
  pr: { number?: number };
  nextAction: string;
  outsideThePlan: string[];
}

/** Header stages plus the single next action the banner names. */
export function buildPlanStepperView(input: PlanStepperInput): PlanStepperView {
  const total = input.steps.length;
  const done = input.steps.filter((s) => s.status === "completed").length;
  const reviewed = input.steps.filter((s) => s.status === "completed" && s.reviewed).length;
  let nextAction: string;
  const inProgress = input.steps.find((s) => s.status === "in_progress");
  const pending = input.steps.find((s) => s.status === "pending");
  const unreviewed = input.steps.find((s) => s.status === "completed" && !s.reviewed);
  if (total === 0) nextAction = "Add a step to the plan";
  else if (inProgress) nextAction = `Finish "${inProgress.title}"`;
  else if (pending) nextAction = `Start "${pending.title}"`;
  else if (unreviewed) nextAction = `Review "${unreviewed.title}"`;
  else if (input.prNumber === undefined) nextAction = "Open a pull request";
  else nextAction = `Merge #${input.prNumber}`;
  return {
    build: { done, total },
    review: { reviewed, total },
    pr: input.prNumber === undefined ? {} : { number: input.prNumber },
    nextAction,
    outsideThePlan: [...input.unownedChangedPaths],
  };
}

/** A fix requested on a reviewed step reopens that same step; only the new change needs review. */
export function reopenStepForFix(steps: readonly PlanStepState[], id: string): PlanStepState[] {
  return steps.map((s) =>
    s.id === id && s.status === "completed" ? { ...s, status: "in_progress", reviewed: false } : s,
  );
}

export function planToMarkdown(input: PlanStepperInput): string {
  const view = buildPlanStepperView(input);
  const lines = [
    `Build ${view.build.done}/${view.build.total} · Review ${view.review.reviewed}/${view.review.total} · PR ${view.pr.number === undefined ? "none" : `#${view.pr.number}`}`,
    `Next: ${view.nextAction}`,
    "",
    ...input.steps.map((s) => `- [${s.status === "completed" ? "x" : " "}] ${s.title}${s.reviewed ? " (reviewed)" : ""}`),
  ];
  if (view.outsideThePlan.length > 0) {
    lines.push("", "## Outside the plan", ...view.outsideThePlan.map((p) => `- ${p}`));
  }
  return lines.join("\n") + "\n";
}
