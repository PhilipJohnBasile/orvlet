import { randomUUID } from "node:crypto";
import type { AppControlPort, AppControlPortResult } from "@orvlet/contracts";
import {
  orvletAppControlResponseSchema,
  appControlCallerPolicySchema,
  orvletProtocolMethods,
  orvletProtocolNotifications,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

/** Longer than the Host's wait for its window, so the Host's own answer arrives first. */
const APP_CONTROL_TIMEOUT_MS = 30_000;

/**
 * App control tools (specs/app-control-tools.md): each call becomes one `interaction/appControl`
 * request to the Host that runs this task. The workspace is this runtime's own binding; the Host
 * refuses any other and relays view and settings changes only to its own window.
 */
export function createProtocolAppControlPort(
  context: Pick<OrvletProtocolAgentServerContext, "requestClient" | "notify" | "logger">,
  workspace: OrvletWorkspaceRef,
): AppControlPort {
  return {
    async execute(input): Promise<AppControlPortResult> {
      input.abortSignal?.throwIfAborted();
      const requestId = input.requestId ?? `${input.sessionId}:app-control:${randomUUID()}`;
      let issued = false;
      let cancellationSent = false;
      const cancel = () => {
        if (!issued || cancellationSent || input.operation.kind !== "wait_task_idle") return;
        cancellationSent = true;
        try {
          context.notify({
            method: orvletProtocolNotifications.appControlCancelled,
            params: { requestId, sessionId: input.sessionId, workspace },
          });
        } catch {
          // Best-effort control delivery must not replace the caller's original abort error.
          context.logger?.warn("App control cancellation notification could not be sent", {
            event: "app_control.cancel_transport_failed",
          });
        }
      };
      input.abortSignal?.addEventListener("abort", cancel, { once: true });
      try {
        const pending = context.requestClient(
          orvletProtocolMethods.interactionAppControl,
          {
            requestId,
            ...(input.retryOf !== undefined ? { retryOf: input.retryOf } : {}),
            sessionId: input.sessionId,
            workspace,
            operation: input.operation,
            ...(input.operation.kind === "set_task_config" ? { callerPolicy: appControlCallerPolicySchema.parse(input.callerPolicy) } : {}),
          },
          orvletAppControlResponseSchema,
          { signal: input.abortSignal, timeoutMs: APP_CONTROL_TIMEOUT_MS },
        );
        issued = true;
        if (input.abortSignal?.aborted) cancel();
        const result = await pending;
        return result as AppControlPortResult;
      } catch (error) {
        // Only "method not found" proves an older Host; every other failure is reported as is.
        if (error instanceof ProtocolRequestError && error.code === -32601) {
          return {
            ok: false,
            code: "unavailable",
            message: "App control is not available on this Orvlet host.",
          };
        }
        throw error;
      } finally {
        input.abortSignal?.removeEventListener("abort", cancel);
      }
    },
  };
}
