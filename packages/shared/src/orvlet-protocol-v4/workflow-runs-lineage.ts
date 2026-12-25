// lineage Reading of the field: reducer From the advanced load
// Transportation `resumedFrom` / `supersededBy` Two narrow readers used when stopping the cause. separate file is because reducer It has reached
// oxlint of 400 The upper limit.

import { WORKFLOW_RUN_STOP_REASONS } from "./workflow-observation-display.js";
import type { WorkflowRunState } from "./workflow-runs.js";

/** on the load run id Fields: Not empty characters are present. */
export function readRunIdField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Causes of cease-to-load: outside of the white list (Old) CLI Unknown new words, or damaged load) read as a absence, not a whole of being lost. */
export function readWorkflowRunStopReason(value: unknown): WorkflowRunState["stopReason"] {
  return typeof value === "string" &&
    (WORKFLOW_RUN_STOP_REASONS as readonly string[]).includes(value)
    ? (value as WorkflowRunState["stopReason"])
    : undefined;
}
