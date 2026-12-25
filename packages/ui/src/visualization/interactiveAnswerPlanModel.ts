import { z } from "zod";
import { PLAN_MAX_GOALS, PLAN_MAX_TARGETS, planItemInputSchema, planTargetSchema, type PlanSuggestion } from "@orvlet/shared/learning-plans";
import { answerComponentBase as base, answerLabel as label } from "./interactiveAnswerPrimitives.js";

// Plan cards (specs/guided-study.md, "Learning plans"). A suggested learning or application plan:
// the card only shows it; Review in a plan hands it to the planner, where every item waits for review.

export const planComponentSchema = z
  .strictObject({
    ...base,
    type: z.literal("plan"),
    targets: z.array(planTargetSchema).max(PLAN_MAX_TARGETS).optional(),
    goals: z.array(label).max(PLAN_MAX_GOALS).optional(),
    items: z.array(planItemInputSchema).min(1).max(50),
  })
  .superRefine((value, context) => {
    const targets = new Set((value.targets ?? []).map((target) => target.id));
    const ids = new Set<string>();
    for (const [index, item] of value.items.entries()) {
      if (ids.has(item.id)) context.addIssue({ code: "custom", path: ["items", index, "id"], message: "Duplicate item ID." });
      ids.add(item.id);
      if (item.target !== undefined && !targets.has(item.target))
        context.addIssue({ code: "custom", path: ["items", index, "target"], message: "An item names a target that is not listed." });
    }
  });

export type PlanComponent = z.infer<typeof planComponentSchema>;

export function planComponentSuggestion(component: PlanComponent): PlanSuggestion {
  return {
    ...(component.targets ? { targets: component.targets } : {}),
    ...(component.goals ? { goals: component.goals } : {}),
    items: component.items,
  };
}
