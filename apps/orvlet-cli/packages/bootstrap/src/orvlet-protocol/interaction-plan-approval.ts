import { raceClientRequestWithV4Interaction } from "./interaction-response-race.js";
import type {
  PermissionBrokerRequest,
  PermissionBrokerRequestOptions,
  PermissionBrokerResult,
} from "@orvlet/contracts";
import {
  orvletProtocolMethods,
  orvletUserInputResponseSchema,
  PLAN_APPROVAL_FRESH_CONTEXT_ANSWER,
  type OrvletUserInputQuestion,
  type OrvletUserInputResponse,
} from "@orvlet/shared";
import type { V4InteractionAnswer } from "../orvlet-protocol-v4/interaction-registry.js";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";
import { EXIT_PLAN_MODE_APPROVAL_QUESTION, planApprovalResponseToBrokerResult } from "./plan-approval-response.js";
import { withInteractionRequestRecovery, createInteractionRegistrationOptions } from "./interaction-request-recovery.js";

const EXIT_PLAN_MODE_APPROVAL_APPROVE = "approve";

export async function requestExitPlanModeApproval(
  context: OrvletProtocolAgentServerContext,
  request: PermissionBrokerRequest,
  options?: PermissionBrokerRequestOptions,
): Promise<PermissionBrokerResult> {
  const response = await raceClientRequestWithV4Interaction(
    context,
    request.requestId,
    options?.signal,
    (signal) =>
      context.requestClient(
        orvletProtocolMethods.interactionRequestUserInput,
        {
          input: request.input,
          prompt: request.reason,
          questions: [createExitPlanModeApprovalQuestion()],
          requestId: request.requestId,
          schema: { interaction: "plan_approval", toolName: request.toolName },
          sessionId: request.sessionId,
          ...(request.origin ? { origin: request.origin } : {}),
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          turnId: request.turnId,
        },
        orvletUserInputResponseSchema,
        withInteractionRequestRecovery(options, signal),
      ),
    // v4 answered plan approval: allow Category optionId = approved by; freeText = Planning feedback
    // (planApprovalResponseToBrokerResult go to plan_approval_feedback deny); otherwise decline.
    (answer) => v4AnswerToPlanApprovalResponse(answer),
    createInteractionRegistrationOptions(request, "other"),
  );

  return planApprovalResponseToBrokerResult(request.input, response);
}

function v4AnswerToPlanApprovalResponse(answer: V4InteractionAnswer): OrvletUserInputResponse {
  // same v4AnswerToUserInputResponse — host adapter crossing the direct route
  // action/content, planApprovalResponseToBrokerResult Continue to do approve/feedback to one.
  if (answer.action) {
    return answer.action === "accept"
      ? { action: "accept", content: answer.content ?? {} }
      : { action: answer.action };
  }
  if (answer.optionId === "allowOnce" || answer.optionId === "allowAlways") {
    return {
      action: "accept",
      content: { answer: EXIT_PLAN_MODE_APPROVAL_APPROVE },
    };
  }
  const feedback = answer.freeText?.trim();
  if (feedback) {
    return { action: "accept", content: { answer: feedback } };
  }
  return { action: "decline" };
}

function createExitPlanModeApprovalQuestion(): OrvletUserInputQuestion {
  return {
    header: "Plan",
    options: [
      {
        description: "Exit plan mode and start implementation.",
        label: "Approve",
        value: EXIT_PLAN_MODE_APPROVAL_APPROVE,
      },
      {
        description: "Approve the plan and start a new task that carries only the plan.",
        label: "Approve and implement in a fresh context",
        value: PLAN_APPROVAL_FRESH_CONTEXT_ANSWER,
      },
    ],
    question: EXIT_PLAN_MODE_APPROVAL_QUESTION,
  };
}
