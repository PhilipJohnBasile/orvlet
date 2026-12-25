import { randomUUID } from "node:crypto";
import type { ModelCouncilPort } from "@orvlet/contracts";
import {
  CONVENE_COUNCIL_HOST_TIMEOUT_MS,
  orvletConveneCouncilResponseSchema,
  orvletProtocolMethods,
  orvletProtocolNotifications,
  type OrvletWorkspaceRef,
} from "@orvlet/shared/orvlet-protocol";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

export function createProtocolModelCouncilPort(
  context: Pick<OrvletProtocolAgentServerContext, "requestClient" | "notify" | "logger">,
  workspace: OrvletWorkspaceRef,
): ModelCouncilPort {
  return {
    async convene({ input, sessionId, abortSignal }) {
      abortSignal?.throwIfAborted();
      const scope = { requestId: randomUUID(), sessionId, workspace };
      const cancel = () => {
        try {
          context.notify({ method: orvletProtocolNotifications.conveneCouncilCancelled, params: scope });
        } catch {
          context.logger?.warn("Council cancellation notification could not be sent", {
            event: "model_council.cancel_transport_failed",
          });
        }
      };
      let listening = false;
      try {
        const pending = context.requestClient(
          orvletProtocolMethods.interactionConveneCouncil,
          { ...input, ...scope },
          orvletConveneCouncilResponseSchema,
          { signal: abortSignal, timeoutMs: CONVENE_COUNCIL_HOST_TIMEOUT_MS + 10_000 },
        );
        abortSignal?.addEventListener("abort", cancel, { once: true });
        listening = true;
        if (abortSignal?.aborted) cancel();
        return await pending;
      } catch (error) {
        if (error instanceof ProtocolRequestError && error.code === -32601) {
          return { ok: false, code: "unavailable", message: "This host does not support the Model Council." };
        }
        throw error;
      } finally {
        if (listening) abortSignal?.removeEventListener("abort", cancel);
      }
    },
  };
}
