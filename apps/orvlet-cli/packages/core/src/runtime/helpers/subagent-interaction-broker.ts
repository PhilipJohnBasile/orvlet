import type {
  PermissionBrokerPort,
  PermissionBrokerRequest,
  PermissionBrokerRequestOptions,
  PermissionBrokerResult,
} from "../deps.js";
import {
  buildSubagentInteractionOrigin,
  type SubagentInteractionOriginContext,
} from "../../subagent/interaction-origin.js";

interface SubagentInteractionBrokerContext extends SubagentInteractionOriginContext {
  parentToolCallId?: PermissionBrokerRequest["toolCallId"] | string;
}

export function createSubagentInteractionBroker(
  parentBroker: PermissionBrokerPort,
  context: SubagentInteractionBrokerContext,
): PermissionBrokerPort {
  return {
    requestPermission(
      request: PermissionBrokerRequest,
      options?: PermissionBrokerRequestOptions,
    ): Promise<PermissionBrokerResult> {
      // The child agent of permission / AskUserQuestion / ExitPlanMode Everyone needs a father task of UI The response;
      // broker request The way to my father session, origin retain child It is easy to belong UI Identify the source of the log.
      //
      // This package can be overlaped.`sessionId` by**The external**(Close to the client)
      // Last rewrite, so any depth ends up at the root session;`origin` In turn, retain**The interior**It is worth it,
      // The affiliation is always the sub-agent that really begins the request, and will not be covered by the external layer into the middle layer.
      return parentBroker.requestPermission(
        {
          ...request,
          sessionId: context.parentSessionId,
          origin: request.origin ?? buildSubagentInteractionOrigin(context, request.turnId),
        },
        options,
      );
    },
  };
}
