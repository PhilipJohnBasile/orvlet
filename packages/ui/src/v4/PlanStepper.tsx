// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useEffect, useMemo, useState } from "react";
import {
  buildPlanStepperView,
  planToMarkdown,
  reopenStepForFix,
  type PlanStepState,
} from "@orvlet/shared/plan-stepper";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useGitHubPullRequest } from "@/git-action-menu/useGitHubPullRequest.js";
import { EMPTY_PLAN_REVIEW, planReviewKey, usePlanReviewStore } from "@/store/planReviewStore.js";

export const TID_PLAN_STEPPER = "plan-stepper";

export interface AgentPlanItem {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed";
}

/** Paths the plan does not mention: uncommitted work no step owns. */
export function pathsOutsideThePlan(paths: readonly string[], steps: readonly AgentPlanItem[]): string[] {
  const text = steps.map((s) => s.content.toLowerCase()).join("\n");
  return paths.filter((path) => {
    const lower = path.toLowerCase();
    const base = lower.split(/[\\/]/u).filter(Boolean).pop() ?? lower;
    return !text.includes(lower) && !text.includes(base);
  });
}

export function fixRequestMessage(title: string, fix: string): string {
  return `Reopen the plan step "${title}" and fix this (keep the rest of the plan as it is): ${fix}`;
}

function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

/** Plan header with Build/Review/PR stages, one next action, in-place reopen, Outside the plan and Markdown (row 2068). */
export function PlanStepper({
  workspacePath,
  workspaceIdentity,
  taskId,
  items,
  changedPaths,
  readOnly,
  send,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
  items: readonly AgentPlanItem[];
  changedPaths: readonly string[];
  readOnly?: boolean;
  send: (text: string) => Promise<boolean>;
}) {
  const key = planReviewKey(workspaceIdentity?.trim() || workspacePath, taskId);
  const review = usePlanReviewStore((state) => state.byTask[key]) ?? EMPTY_PLAN_REVIEW;
  const setReview = usePlanReviewStore((state) => state.set);
  const pr = useGitHubPullRequest({ workspacePath, workspaceIdentity, open: false });
  const [fixFor, setFixFor] = useState<string | null>(null);
  const [fixText, setFixText] = useState("");

  // A reopened step is "restarted" once the agent moves off done, and the reopen ends when it finishes again.
  useEffect(() => {
    let changed = false;
    const reopened = { ...review.reopened };
    for (const item of items) {
      const state = reopened[item.id];
      if (state === "waiting" && item.status !== "completed") { reopened[item.id] = "restarted"; changed = true; }
      else if (state === "restarted" && item.status === "completed") { delete reopened[item.id]; changed = true; }
    }
    if (changed) setReview(key, { ...review, reopened });
  }, [items, key, review, setReview]);

  const steps: PlanStepState[] = useMemo(() => {
    const base = items.map((item) => ({
      id: item.id,
      title: item.content,
      status: item.status,
      reviewed: review.reviewed.includes(item.id),
    }));
    return Object.keys(review.reopened).reduce((acc, id) => reopenStepForFix(acc, id), base);
  }, [items, review]);
  const outside = pathsOutsideThePlan(changedPaths, items);
  const input = { steps, ...(pr.pullRequest ? { prNumber: pr.pullRequest.number } : {}), unownedChangedPaths: outside };
  const view = buildPlanStepperView(input);
  if (items.length === 0) return null;

  const markReviewed = (id: string) => setReview(key, { ...review, reviewed: [...review.reviewed, id] });
  const requestFix = (step: PlanStepState) => {
    setReview(key, {
      reviewed: review.reviewed.filter((id) => id !== step.id),
      reopened: { ...review.reopened, [step.id]: "waiting" },
    });
    void send(fixRequestMessage(step.title, fixText.trim() || "see the review comments"));
    setFixFor(null);
    setFixText("");
  };
  const markdown = planToMarkdown(input);

  return (
    <section className="space-y-1 px-2 py-1" data-testid={TID_PLAN_STEPPER} aria-label="Plan progress">
      <p className="text-ui-sm tabular-nums" data-plan-stages="true">
        Build {view.build.done}/{view.build.total} · Review {view.review.reviewed}/{view.review.total} · PR{" "}
        {view.pr.number === undefined ? "—" : `#${view.pr.number}`}
      </p>
      <p className="text-ui-base font-medium" data-plan-next-action="true">Next: {view.nextAction}</p>
      <ul className="space-y-0.5">
        {steps.map((step) => (
          <li key={step.id} className="flex items-center gap-2 text-ui-base" data-plan-step={step.id} data-plan-step-status={step.status}>
            <span className="min-w-0 flex-1 truncate">{step.title}</span>
            {step.status === "completed" && !readOnly ? (
              <>
                {step.reviewed ? <span className="text-ui-sm text-[var(--color-success)]">Reviewed</span> : <Button type="button" variant="ghost" onClick={() => markReviewed(step.id)}>Mark reviewed</Button>}
                <Button type="button" variant="ghost" onClick={() => setFixFor(step.id)}>Request fix</Button>
              </>
            ) : null}
          </li>
        ))}
      </ul>
      {fixFor ? (
        <form className="flex gap-1" onSubmit={(event) => { event.preventDefault(); const step = steps.find((s) => s.id === fixFor); if (step) requestFix(step); }}>
          <Input aria-label="Fix to request" value={fixText} onChange={(event) => setFixText(event.target.value)} placeholder="What needs fixing" />
          <Button type="submit" variant="outline">Send fix request</Button>
        </form>
      ) : null}
      {outside.length > 0 ? (
        <div data-plan-outside="true">
          <p className="text-ui-sm font-medium">Outside the plan</p>
          <ul className="text-ui-sm text-[var(--color-foreground-subtle)]">{outside.map((path) => <li key={path} className="truncate">{path}</li>)}</ul>
        </div>
      ) : null}
      <div className="flex gap-1">
        <Button type="button" variant="ghost" onClick={() => void pr.refresh()}>Refresh PR</Button>
        <Button type="button" variant="ghost" onClick={() => void navigator.clipboard?.writeText(markdown)}>Copy as Markdown</Button>
        <Button type="button" variant="ghost" onClick={() => download("plan.md", markdown)}>Save as Markdown</Button>
      </div>
    </section>
  );
}
