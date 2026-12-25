import { MotionUnavailableError, type MotionPort } from "@orvlet/contracts";
import { orvletMotionResponseSchema, orvletProtocolMethods, type OrvletWorkspaceRef } from "@orvlet/shared";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

const MOTION_TIMEOUT_MS = 30_000;

/**
 * CreateMotion / EditMotion / ReadMotion (specs/editable-motion.md, "Agent tools"): asks the owning
 * Host for the motion documents of this runtime's own task and workspace binding; the Host refuses
 * any other workspace and any task that does not belong to it.
 */
export function createProtocolMotionPort(context: OrvletProtocolAgentServerContext, workspace: OrvletWorkspaceRef): MotionPort {
  return {
    async request(input) {
      try {
        return await context.requestClient(
          orvletProtocolMethods.interactionMotion,
          {
            // Stable per tool call, so a retried create cannot make a second document.
            requestId: `${input.sessionId}:motion:${input.toolCallId}`,
            sessionId: input.sessionId,
            workspace,
            operation: input.operation,
          },
          orvletMotionResponseSchema,
          { signal: input.abortSignal, timeoutMs: MOTION_TIMEOUT_MS },
        );
      } catch (error) {
        // Only "method not found" proves an older Host; every other failure is reported as is.
        if (error instanceof ProtocolRequestError && error.code === -32601) throw new MotionUnavailableError();
        throw error;
      }
    },
  };
}
