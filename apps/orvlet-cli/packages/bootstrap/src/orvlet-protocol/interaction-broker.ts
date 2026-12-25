import {
  ACP_ELICITATION_TOOL_NAME,
  MCP_ELICITATION_TOOL_NAME,
} from "@orvlet/shared/mcp-elicitation";
import { orvletProtocolMethods, orvletTakeoverGateResultSchema } from "@orvlet/shared";
import {
  ASK_USER_QUESTION_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  type PermissionBrokerPort,
} from "@orvlet/contracts";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";
import { requestPermission } from "./interaction-permission.js";
import { requestUserInput } from "./interaction-user-input.js";
import { requestMcpElicitation } from "./interaction-mcp-elicitation.js";
import { requestExitPlanModeApproval } from "./interaction-plan-approval.js";



export function createProtocolInteractionBroker(
  context: OrvletProtocolAgentServerContext,
): PermissionBrokerPort {
  return {
    requestPermission(request, options) {
      if (request.toolName === ASK_USER_QUESTION_TOOL_NAME) {
        return requestUserInput(context, request, options);
      }
      if (request.toolName === EXIT_PLAN_MODE_TOOL_NAME) {
        return requestExitPlanModeApproval(context, request, options);
      }
      if (
        request.toolName === MCP_ELICITATION_TOOL_NAME ||
        request.toolName === ACP_ELICITATION_TOOL_NAME
      ) {
        // An external ACP agent's elicitation uses the same bounded form/URL model and the same
        // desktop interaction as an MCP server's; only the label and broker route differ.
        return requestMcpElicitation(context, request, options);
      }
      return requestPermission(context, request, options);
    },
    async takeoverGate(request) {
      try {
        return await context.requestClient(
          orvletProtocolMethods.interactionTakeoverGate,
          request,
          orvletTakeoverGateResultSchema,
        );
      } catch {
        // A Host that predates the pre-emit gate: the ask keeps the ordinary path, and the later
        // interaction/requestPermission hold still keeps the agent's held step from running.
        return { proceed: true };
      }
    },
  };
}

export { FULL_ACCESS_GRANTED_REASON } from "./interaction-permission.js";
export { v4AnswerToPermissionResponse } from "./interaction-permission.js";
export { requestMcpElicitation } from "./interaction-mcp-elicitation.js";
