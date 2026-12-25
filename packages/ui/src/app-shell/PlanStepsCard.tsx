// Structured, editable plans in the plan side pane (specs/plan-approval.md): while the plan waits
// for approval its steps can be edited (the edit is a renderer draft sent with the answer); after
// approval the steps show as checkboxes that the agent ticks through its todo list.
import { memo, useMemo, useState } from "react";
import { ArrowDownIcon, ArrowUpIcon, CheckIcon, CircleDotIcon, CircleIcon, ListChecksIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { extractPlanSteps } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { setPlanEdit, usePlanEdit } from "@/lib/planComments.js";
import { buildEditedPlan, matchStepStatuses, moveStep, removeStep, type PlanStepStatus } from "@/lib/planSteps.js";

export const PlanStepsCard = memo(function PlanStepsCard({
  commentsKey,
  markdown,
  awaitingApproval,
  planItems,
}: {
  commentsKey: string;
  markdown: string;
  awaitingApproval: boolean;
  /** The task's plan state (its todo list), for the checkboxes after approval. */
  planItems: readonly { content: string; status: PlanStepStatus }[] | undefined;
}) {
  const editedPlan = usePlanEdit(commentsKey);
  const effective = awaitingApproval && editedPlan ? editedPlan : markdown;
  const steps = useMemo(() => extractPlanSteps(effective), [effective]);
  const [draft, setDraft] = useState<string[] | null>(null);

  if (draft) {
    return (
      <section className="mb-4 space-y-2 rounded-lg border border-border bg-card px-3 py-2" aria-label="Edit the plan's steps" data-testid="plan-steps-editor">
        <p className="text-ui-sm text-foreground-subtle">Edit, reorder, add or remove steps. Approve sends your version.</p>
        <ol className="space-y-1.5">
          {draft.map((step, index) => (
            <li key={index} className="flex items-center gap-1.5">
              <span className="w-6 shrink-0 text-right text-ui-sm text-foreground-subtlest">{index + 1}.</span>
              <Input
                value={step}
                aria-label={`Step ${index + 1}`}
                data-testid={`plan-step-input-${index}`}
                className="min-w-0 flex-1 text-ui-base"
                onChange={(event) => setDraft(draft.map((value, position) => (position === index ? event.target.value : value)))}
              />
              <Button type="button" variant="ghost" size="icon-sm" aria-label={`Move step ${index + 1} up`} disabled={index === 0} onClick={() => setDraft(moveStep(draft, index, -1))}>
                <ArrowUpIcon className="size-3.5" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={`Move step ${index + 1} down`}
                disabled={index === draft.length - 1}
                onClick={() => setDraft(moveStep(draft, index, 1))}
              >
                <ArrowDownIcon className="size-3.5" aria-hidden="true" />
              </Button>
              <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove step ${index + 1}`} onClick={() => setDraft(removeStep(draft, index))}>
                <Trash2Icon className="size-3.5" aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ol>
        <div className="flex flex-wrap justify-between gap-1.5">
          <Button type="button" size="sm" variant="outline" data-testid="plan-step-add" onClick={() => setDraft([...draft, ""])}>
            <PlusIcon className="size-3.5" aria-hidden="true" />
            Add step
          </Button>
          <div className="flex gap-1.5">
            <Button type="button" size="sm" variant="ghost" onClick={() => setDraft(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="plan-steps-done"
              onClick={() => {
                setPlanEdit(commentsKey, buildEditedPlan(markdown, draft));
                setDraft(null);
              }}
            >
              Done
            </Button>
          </div>
        </div>
      </section>
    );
  }

  if (steps.length === 0 && !awaitingApproval) return null;
  const views = awaitingApproval
    ? steps.map((text) => ({ text, status: "pending" as PlanStepStatus }))
    : matchStepStatuses(steps, planItems);
  const done = views.filter((view) => view.status === "completed").length;
  return (
    <section className="mb-4 rounded-lg border border-border bg-card px-3 py-2" aria-label="Plan steps" data-testid="plan-steps-card">
      <div className="mb-1.5 flex flex-wrap items-center gap-2">
        <ListChecksIcon className="size-3.5 text-foreground-subtle" aria-hidden="true" />
        <p className="min-w-0 flex-1 text-ui-sm font-medium text-foreground">
          {awaitingApproval
            ? editedPlan
              ? "Steps (edited by you; Approve sends this version)"
              : "Steps"
            : `Steps: ${done} of ${views.length} done`}
        </p>
        {awaitingApproval ? (
          <>
            {editedPlan ? (
              <Button type="button" size="sm" variant="ghost" data-testid="plan-steps-discard" onClick={() => setPlanEdit(commentsKey, null)}>
                Discard edits
              </Button>
            ) : null}
            <Button type="button" size="sm" variant="outline" data-testid="plan-steps-edit" onClick={() => setDraft(steps.length > 0 ? [...steps] : [""])}>
              Edit steps
            </Button>
          </>
        ) : null}
      </div>
      {views.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle">This plan has no checklist. Edit steps to add one.</p>
      ) : (
        <ol className="space-y-1" data-testid="plan-steps-list">
          {views.map((view, index) => (
            <li key={`${index}:${view.text}`} className="flex items-start gap-2 text-ui-base" data-plan-step-status={view.status}>
              <StepStatusIcon status={view.status} />
              <span className={view.status === "completed" ? "text-foreground-subtle line-through" : "text-foreground"}>{view.text}</span>
              <span className="sr-only">{view.status === "completed" ? "(done)" : view.status === "inProgress" ? "(in progress)" : "(not started)"}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
});

function StepStatusIcon({ status }: { status: PlanStepStatus }) {
  if (status === "completed") return <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-foreground" aria-hidden="true" />;
  if (status === "inProgress") return <CircleDotIcon className="mt-0.5 size-3.5 shrink-0 text-foreground" aria-hidden="true" />;
  return <CircleIcon className="mt-0.5 size-3.5 shrink-0 text-foreground-subtlest" aria-hidden="true" />;
}
