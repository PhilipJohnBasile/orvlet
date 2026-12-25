import { trainingAgentCostText, type TrainingAgentPlan } from "@orvlet/shared/training-agent";

/** The lines of the training-job approval: Orvlet's signed plan (summary, cost, criteria, warnings), never the agent's prose. */
export function trainingPromptTargets<T>(input: unknown, target: (labelKey: string, value: string) => T): T[] {
  const plan = ((input ?? {}) as { plan?: Partial<TrainingAgentPlan> }).plan ?? {};
  return [
    target("permission.target.appControl.trainingPlan", plan.summary ?? "unknown job"),
    target("permission.target.appControl.trainingCost", trainingAgentCostText(plan.expectedCost)),
    target("permission.target.appControl.trainingSuccess", (plan.successCriteria ?? []).join("; ")),
    ...((plan.warnings ?? []).length ? [target("permission.target.appControl.trainingWarnings", (plan.warnings ?? []).join("; "))] : []),
  ];
}
