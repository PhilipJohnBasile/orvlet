import { ModelRequestSessionType, ModelRetryBudget, type SessionTaskType } from "@orvlet/contracts";

/**
 * Model request by host session to make a hard class; workflow child not subagent, The service statistics are unified other.
 */
export function resolveModelRequestSessionTypeFromTaskType(
  taskType: SessionTaskType | undefined,
): ModelRequestSessionType {
  if (taskType === "subagent_child") return ModelRequestSessionType.Subagent;
  if (taskType === "workflow_child" || taskType === "nested_workflow_child") {
    return ModelRequestSessionType.Other;
  }
  return ModelRequestSessionType.Main;
}

/**
 * workflow actor (Included in workflow of actor)The model requests**No limit**Re-test budget: the model error is no
 * workflow The mistake, by runner with the greatest effort to recover.
 * The rest session (Main session, subagent, fork…)The followers adapter The default budget.
 */
export function resolveModelRetryBudgetFromTaskType(
  taskType: SessionTaskType | undefined,
): ModelRetryBudget {
  if (taskType === "workflow_child" || taskType === "nested_workflow_child") {
    return ModelRetryBudget.Unbounded;
  }
  return ModelRetryBudget.Default;
}
