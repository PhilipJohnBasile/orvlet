import {
  AppControlPlanTrainingJobInputJsonSchema,
  AppControlPlanTrainingJobInputSchema,
  AppControlStartTrainingJobInputJsonSchema,
  AppControlStartTrainingJobInputSchema,
} from "@orvlet/contracts";
import { APP_CONTROL_TOOL_NAMES, type TrainingAgentJob, type TrainingAgentPlan } from "@orvlet/shared";
import { alwaysAskInTasksGroup } from "./app-control-host-helpers.js";
import type { ToolEntry } from "../types.js";
import { entry } from "./app-control-entry.js";

/** Model Studio agent tools (row 2814): plan a job (read-only), then start exactly that plan after the user approves it. */
export function createAppControlTrainingEntries(): ToolEntry[] {
  return [
    entry({
      name: APP_CONTROL_TOOL_NAMES.planTrainingJob,
      capability: "Plan a Model Studio training, merge or quantization job without starting it",
      description:
        "Plan a Model Studio job without starting anything: fine_tune (a LoRA fine-tune of a local model on a JSONL dataset), merge_adapters (a weighted average of adapters of one base) or quantize (MLX quantization). Give measurable success_criteria. Orvlet returns a signed plan with the expected time, memory and disk cost and any warnings. Show it to the user, then use app_start_training_job with the plan unchanged.",
      inputSchema: AppControlPlanTrainingJobInputJsonSchema,
      runtimeInputSchema: AppControlPlanTrainingJobInputSchema,
      toOperation: (input) => ({ kind: "training_plan", job: input.job as TrainingAgentJob, successCriteria: input.success_criteria as string[] }),
    }),
    alwaysAskInTasksGroup(
      entry({
        name: APP_CONTROL_TOOL_NAMES.startTrainingJob,
        capability: "Start a planned Model Studio job after the user approves its plan",
        description:
          "Start the job of a plan returned by app_plan_training_job. The user is always asked and sees the plan, its expected cost and its success criteria; the job cannot start without that approval, and a changed or old plan is refused.",
        inputSchema: AppControlStartTrainingJobInputJsonSchema,
        runtimeInputSchema: AppControlStartTrainingJobInputSchema,
        toOperation: (input) => ({ kind: "training_start", plan: input.plan as TrainingAgentPlan }),
      }),
      "Starts a training, merge or quantization job from a plan Orvlet issued",
    ),
  ];
}
