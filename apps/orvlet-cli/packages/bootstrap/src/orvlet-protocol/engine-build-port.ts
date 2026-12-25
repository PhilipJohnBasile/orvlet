import { randomUUID } from "node:crypto";
import { EngineBuildUnavailableError, type EngineBuildPort } from "@orvlet/contracts";
import { orvletProtocolMethods, type OrvletWorkspaceRef } from "@orvlet/shared";
import { orvletEngineBuildResponseSchema } from "@orvlet/shared/engine-builds-host";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

/** An evaluation loads the model and runs every frozen workload; the run's own deadline bounds it. */
const ENGINE_BUILD_TIMEOUT_MS = 30 * 60_000;
const ENGINE_BUILD_CANCEL_TIMEOUT_MS = 30_000;

/**
 * EngineBuild (specs/agent-built-inference-engines.md): asks the owning Host about the engine-build
 * runs of this runtime's own workspace binding; the Host refuses any other. Cancelling an `evaluate`
 * sends a `cancel` for its run, so the running attempt settles as cancelled.
 */
export function createProtocolEngineBuildPort(context: OrvletProtocolAgentServerContext, workspace: OrvletWorkspaceRef): EngineBuildPort {
  const ask = async (sessionId: string, agentName: string, request: unknown, options: { signal?: AbortSignal; timeoutMs: number }) => {
    let result;
    try {
      result = await context.requestClient(
        orvletProtocolMethods.interactionEngineBuild,
        { requestId: `${sessionId}:engine-build:${randomUUID()}`, sessionId, agentName, workspace, request },
        orvletEngineBuildResponseSchema,
        { ...(options.signal ? { signal: options.signal } : {}), timeoutMs: options.timeoutMs },
      );
    } catch (error) {
      // Only "method not found" proves an older Host; every other failure is reported as is.
      if (error instanceof ProtocolRequestError && error.code === -32601) throw new EngineBuildUnavailableError();
      throw error;
    }
    if (!result.ok) throw new Error(result.errorMessage);
    return result.text;
  };
  return {
    async request(input) {
      const signal = input.abortSignal;
      const request = input.request;
      if (request.action !== "evaluate" || !signal) {
        return ask(input.sessionId, input.agentName, request, { ...(signal ? { signal } : {}), timeoutMs: ENGINE_BUILD_TIMEOUT_MS });
      }
      const cancel = () => {
        void ask(input.sessionId, input.agentName, { action: "cancel", runId: request.runId }, { timeoutMs: ENGINE_BUILD_CANCEL_TIMEOUT_MS }).catch(() => {});
      };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        return await ask(input.sessionId, input.agentName, request, { signal, timeoutMs: ENGINE_BUILD_TIMEOUT_MS });
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
  };
}
