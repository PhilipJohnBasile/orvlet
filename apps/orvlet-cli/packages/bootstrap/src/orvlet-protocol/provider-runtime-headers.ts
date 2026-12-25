import { randomUUID } from "node:crypto";
import {
  orvletProtocolMethods,
  orvletProtocolNotifications,
  orvletProviderRuntimeHeadersResponseSchema,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import type { OrvletAppOptions } from "../app/types.js";
import {
  ProtocolRequestError,
  protocolTraceFromTraceContext,
  type OrvletProtocolAgentServerContext,
} from "./server-types.js";

// When the SDK receives no response, the UI timeout does not start; the port's total time is counted together with the lines and the evidence analysis.
const PROVIDER_RUNTIME_HEADERS_TIMEOUT_MS = 180_000;
const CLIENT_REQUEST_TIMEOUT_CODE = -32022;

export function createProviderRuntimeHeadersPort(
  context: OrvletProtocolAgentServerContext,
  workspace: OrvletWorkspaceRef,
): NonNullable<OrvletAppOptions["providerRuntimeHeadersPort"]> {
  return {
    shouldRefreshBeforeModelRequest(input) {
      return context.deps.requiresProviderRequestAuth?.(input) ?? false;
    },
    async refreshBeforeModelRequest(input) {
      const requestId = `${input.sessionId}:provider-runtime-headers:${randomUUID()}`;
      let result;
      try {
        result = await context.requestClient(
          orvletProtocolMethods.interactionRequestProviderRuntimeHeaders,
          {
            // Joint requests within the same millisecond cannot share the link key, otherwise pending The answer will be covered or used.
            requestId,
            sessionId: input.sessionId,
            turnId: input.turnId,
            workspace,
            modelSelection: { providerId: input.providerId, modelId: input.modelId },
            providerId: input.providerId,
            ...(input.credentialBinding ? { credentialBinding: input.credentialBinding } : {}),
            ...(input.credentialOutcome ? { credentialOutcome: input.credentialOutcome } : {}),
            ...(input.credentialRefresh ? { credentialRefresh: true as const } : {}),
            ...(input.endpointLease ? { endpointLease: { leaseId: input.endpointLease.leaseId } } : {}),
            reason: input.reason,
          },
          orvletProviderRuntimeHeadersResponseSchema,
          {
            signal: input.abortSignal,
            trace: protocolTraceFromTraceContext(input.traceContext),
            timeoutMs: PROVIDER_RUNTIME_HEADERS_TIMEOUT_MS,
          },
        );
      } catch (error) {
        // requestClient abort Only cleaning CLI Waiting to, Host It continues to hold the evidence analysis line until overtime.
        // Only this port sends cancellation, no change other reverses RPC The life cycle.
        const timedOut =
          error instanceof ProtocolRequestError && error.code === CLIENT_REQUEST_TIMEOUT_CODE;
        // All time and initiative stop must be released Host; otherwise CLI Failed, the old request will still occupy the team.
        if (input.abortSignal?.aborted || timedOut) {
          context.notify({
            method: orvletProtocolNotifications.providerRuntimeHeadersCancelled,
            trace: protocolTraceFromTraceContext(input.traceContext),
            params: { workspace, sessionId: input.sessionId, requestId },
          });
        }
        if (timedOut) {
          const timeoutError = new ProtocolRequestError(
            CLIENT_REQUEST_TIMEOUT_CODE,
            "Provider runtime headers request timed out. Please send your message again.",
            error.data,
          );
          timeoutError.cause = error;
          throw timeoutError;
        }
        throw error;
      }
      if (!result.headersApplied) {
        // runtime header Updates failure may result from configuration reading failure or lack of evidence;
        // It cannot be unified to a single failure document, otherwise it will hide the true root and mislead the re-test strategy.
        throw new ProtocolRequestError(
          -32031,
          result.errorMessage ??
            "Provider runtime headers were not applied before model request attempt.",
          {
            providerId: input.providerId,
            reason: input.reason,
            workspaceKey: workspace.workspaceKey,
          },
        );
      }
      // Runtime headers are refreshed per request, but the provider registry revision is shared
      // workspace-level state: a refresh after this request started advances that revision, so the
      // whole-registry revision cannot be used to decide whether this request's headers applied.
      return result;
    },
    // Local endpoint pools (specs/ollama-endpoint-pools.md): one outcome report per lease, as a
    // notification; the Host never retries the prompt elsewhere because of it.
    async releaseEndpointLease(input) {
      context.notify({
        method: orvletProtocolNotifications.providerEndpointLeaseReleased,
        trace: protocolTraceFromTraceContext(input.traceContext),
        params: {
          workspace,
          sessionId: input.sessionId,
          providerId: input.providerId,
          leaseId: input.leaseId,
          outcome: input.outcome,
          ...(input.retryAfterMs === undefined ? {} : { retryAfterMs: input.retryAfterMs }),
        },
      });
    },
  };
}
