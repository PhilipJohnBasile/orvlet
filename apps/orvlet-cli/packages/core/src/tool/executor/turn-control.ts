import {
  isAutomationCreateLimitError,
  CoreErrorType,
  AMEND_WORKFLOW_TOOL_NAME,
  CREATE_WORKFLOW_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  type CollaborationMode,
} from "@orvlet/contracts";
import type { ToolEntry, ToolExecutionResult } from "../types.js";

const DEFAULT_EXIT_PLAN_DENIED_MESSAGE = `Permission denied for ${EXIT_PLAN_MODE_TOOL_NAME}`;
const EXIT_PLAN_DENIED_BY_USER_MESSAGE = "The plan was not approved by the user.";
const WORKFLOW_REFINE_DENIED_BY_USER_MESSAGE = "The workflow run was not approved by the user.";
const AUTOMATION_CREATE_LIMIT_MODEL_MESSAGE =
  "Automation creation was not performed because the global retained-task limit of 20 was reached. " +
  "This limit cannot be recovered automatically in the current turn. Do not list, delete, overwrite, " +
  "retry, or use another tool. Reply once in the user's language that they must manually delete an " +
  "existing task on the Automations page and then retry.";

export function withAutomationCreateLimitTurnStop(
  result: ToolExecutionResult,
  input: { error: unknown; toolName: string },
): ToolExecutionResult {
  if (
    result.success ||
    input.toolName !== "CronCreate" ||
    !isAutomationCreateLimitError(input.error)
  ) {
    return result;
  }

  // Creating the upper limit is the product limit that requires the user to manually release the number, not Agent The errors can be recovered.
  // The model is hidden.” Delete...”Provokative original errors and requests executor Cancel the current step The follow-up tools.
  return {
    ...result,
    modelContent: AUTOMATION_CREATE_LIMIT_MODEL_MESSAGE,
    turnControl: {
      reason: "automation_create_limit",
      stopTurnAfterResult: true,
    },
  };
}

export function withPlanExitDeniedTurnStop(
  result: ToolExecutionResult,
  input: {
    mode: CollaborationMode;
    planEnabled?: boolean;
    toolName: string;
  },
): ToolExecutionResult {
  if (
    !(input.planEnabled ?? input.mode === "plan") ||
    input.toolName !== EXIT_PLAN_MODE_TOOL_NAME ||
    result.success
  ) {
    return result;
  }

  const feedback = readPlanExitDeniedFeedback(result);
  if (feedback) {
    return {
      ...result,
      followUpUserInput: {
        input: feedback,
        reasonSource: "plan_approval_feedback",
      },
      // feedback will pass steer becoming true user message; tool_result Only expressing the plan is rejected,
      // I can’t promise feedback must follow, otherwise steer when rejected provider You will see no follow-up user message.
      modelContent: EXIT_PLAN_DENIED_BY_USER_MESSAGE,
    };
  }

  // Refusal to withdraw from the program represents the user to continue discussing, not to take it as a common tool error to continue to feed the model self-writing plan.
  return {
    ...result,
    turnControl: {
      reason: "plan_exit_denied",
      stopTurnAfterResult: true,
    },
  };
}

function readPlanExitDeniedFeedback(result: ToolExecutionResult): string | undefined {
  if (result.error?.type !== CoreErrorType.PermissionDenied) {
    return undefined;
  }
  // project rule / hook / broker It may also return deny + reason;
  // only ExitPlanMode Approval of custom input bands source It can be interpreted as a user’s modification of opinion.
  if (result.error.reasonSource !== "plan_approval_feedback") {
    return undefined;
  }
  const message = result.error.message.trim();
  if (!message || message === DEFAULT_EXIT_PLAN_DENIED_MESSAGE) {
    return undefined;
  }
  return message;
}

/**
 * workflow Operating the confirmation window Refine Reply to.
 * and withPlanExitDeniedTurnStop similar but smaller: only feedback upgrades, no stops turn branch —
 * Normal Deny This is the first time that a person has been given the right to choose a language (feeding standards permissions) turn Continued, feedback steer becoming true
 * user message The model is the same turn In-modified scripts re-reveal, re-revial naturally trigger a new round of confirmation.
 * Not to mode to enter: CreateWorkflow of ask I was ignoring the model ( alwaysAsk).
 */
export function withWorkflowRefineDeniedFollowUp(
  result: ToolExecutionResult,
  input: { toolName: string },
): ToolExecutionResult {
  if (
    (input.toolName !== CREATE_WORKFLOW_TOOL_NAME && input.toolName !== AMEND_WORKFLOW_TOOL_NAME) ||
    result.success
  ) {
    return result;
  }
  const feedback = readWorkflowRefineDeniedFeedback(result);
  if (!feedback) {
    return result;
  }
  return {
    ...result,
    followUpUserInput: {
      input: feedback,
      reasonSource: "workflow_refine_feedback",
    },
    // tool_result Only expressed operation is not approved, cannot promise feedback must follow,
    // otherwise steer when rejected provider You will see no follow-up user message.
    modelContent: WORKFLOW_REFINE_DENIED_BY_USER_MESSAGE,
  };
}

function readWorkflowRefineDeniedFeedback(result: ToolExecutionResult): string | undefined {
  if (result.error?.type !== CoreErrorType.PermissionDenied) {
    return undefined;
  }
  // same readPlanExitDeniedFeedback: hook / project rule of deny + reason Not with the special source,
  // Not to be upgraded to user messages.
  if (result.error.reasonSource !== "workflow_refine_feedback") {
    return undefined;
  }
  const message = result.error.message.trim();
  return message || undefined;
}

// submit_result The final instrument in it ToolEntry.metadata The statement stopTurnOnSuccess=true: Their
// Successful results indicate a final submission, must be completed actor of turn. Read the statement here metadata, Not hard coding by the tool
// — terminal is a general inner ability (any future terminal tool can be reused), with the failed side
// withPlanExitDeniedTurnStop / withAutomationCreateLimitTurnStop by tool Specific error/state to enter
// Conditional stop These tools handler Guaranteed Success⟺The end ( gate to be wrong, reject take the failure path), so it is unnecessary
// handler Side signal channel.
export function withTerminalToolTurnStop(
  result: ToolExecutionResult,
  input: { entry: ToolEntry },
): ToolExecutionResult {
  if (!result.success || input.entry.metadata.stopTurnOnSuccess !== true) {
    return result;
  }
  return {
    ...result,
    turnControl: {
      reason: "subagent_terminal",
      stopTurnAfterResult: true,
    },
  };
}
