import { randomUUID } from "node:crypto";
import type { ComputerUsePort, ComputerUsePortResult } from "@orvlet/contracts";
import { orvletComputerUseExecuteResultSchema, orvletProtocolMethods } from "@orvlet/shared";
import {
  protocolTraceFromTraceContext,
  requireSession,
  type OrvletProtocolAgentServerContext,
} from "./server-types.js";

/**
 * ProtocolComputerUseBroker — the agent-side ComputerUsePort (specs/computer-use.md).
 *
 * Each command becomes one `interaction/computerUseExecute` request to the Host, which forwards it
 * to Electron Main and its native helper. An aborted tool call sends a follow-up `cancelRequest`
 * for the same request id, so Main can end the in-flight input.
 */
export function createProtocolComputerUseBroker(
  context: OrvletProtocolAgentServerContext,
): ComputerUsePort {
  return {
    async execute({ sessionId, turnId, toolCallId, command, traceContext, signal }) {
      const record = requireSession(context, sessionId);
      const workspaceIdentity = record.workspace.workspaceIdentity?.trim() || undefined;
      const remoteSessionId = record.workspace.remoteSessionId?.trim() || undefined;
      const workspacePath = record.workspace.workspacePath;
      const effectiveTurnId = turnId ?? (traceContext?.turnId ? String(traceContext.turnId) : undefined);
      const base = {
        sessionId,
        ...(effectiveTurnId ? { turnId: effectiveTurnId } : {}),
        ...(toolCallId ? { toolCallId } : {}),
        workspaceKey: workspaceIdentity ?? workspacePath,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      };
      const requestId = randomUUID();
      const trace = traceContext ? { trace: protocolTraceFromTraceContext(traceContext) } : {};
      const cancel = (): void => {
        void context
          .requestClient(
            orvletProtocolMethods.interactionComputerUseExecute,
            { ...base, requestId: randomUUID(), command: { method: "cancelRequest", requestId } },
            orvletComputerUseExecuteResultSchema,
            trace,
          )
          .catch(() => undefined);
      };
      if (signal?.aborted) {
        return { ok: false, error: { code: "cancelled", message: "The tool call was cancelled." } };
      }
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        const result = await context.requestClient(
          orvletProtocolMethods.interactionComputerUseExecute,
          { ...base, requestId, command },
          orvletComputerUseExecuteResultSchema,
          { ...trace, ...(signal ? { signal } : {}) },
        );
        return result as ComputerUsePortResult;
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
    },
  };
}
