// Structured, editable plans in the plan side pane (specs/plan-approval.md): the step editor's
// model and the step checkboxes after approval. The step parsing itself lives in @orvlet/shared.
import { extractPlanSteps, replacePlanSteps } from "@orvlet/shared";

export type PlanStepStatus = "pending" | "inProgress" | "completed";

export interface PlanStepView {
  text: string;
  status: PlanStepStatus;
}

export function moveStep(steps: readonly string[], index: number, direction: -1 | 1): string[] {
  const target = index + direction;
  if (index < 0 || index >= steps.length || target < 0 || target >= steps.length) return [...steps];
  const next = [...steps];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

export function removeStep(steps: readonly string[], index: number): string[] {
  return steps.filter((_, position) => position !== index);
}

/** The edited plan for the answer, or null when the edit changes nothing. */
export function buildEditedPlan(markdown: string, steps: readonly string[]): string | null {
  const next = replacePlanSteps(markdown, steps);
  const same =
    JSON.stringify(extractPlanSteps(next)) === JSON.stringify(extractPlanSteps(markdown)) && next === markdown;
  return same ? null : next;
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Each step's status from the task's plan state (the todo list the agent ticks): matched by text
 * first, then by position; a step without a match is pending.
 */
export function matchStepStatuses(
  steps: readonly string[],
  items: readonly { content: string; status: PlanStepStatus }[] | undefined,
): PlanStepView[] {
  const list = items ?? [];
  const byText = new Map<string, PlanStepStatus>();
  for (const item of list) byText.set(normalize(item.content), item.status);
  return steps.map((text, index) => ({
    text,
    status: byText.get(normalize(text)) ?? list[index]?.status ?? "pending",
  }));
}
